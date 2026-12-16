// Package github is the API-only GitHub App client. It owns App JWT creation
// and short-lived installation tokens; callers receive repository metadata,
// commit IDs, and archive streams, never credentials.
package github

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/ryabinski-labs/discernive/backend/internal/apperr"
	"github.com/ryabinski-labs/discernive/backend/internal/db"
)

const apiVersion = "2022-11-28"

type Config struct {
	AppID            string
	PrivateKeyBase64 string
	APIBaseURL       string
}

type Client struct {
	appID   string
	key     *rsa.PrivateKey
	baseURL *url.URL
	http    *http.Client
	now     func() time.Time
}

func NewClient(cfg Config) (*Client, error) {
	if strings.TrimSpace(cfg.AppID) == "" || strings.TrimSpace(cfg.PrivateKeyBase64) == "" {
		return nil, fmt.Errorf("github: app ID and private key are required")
	}
	keyBytes, err := base64.StdEncoding.DecodeString(cfg.PrivateKeyBase64)
	if err != nil {
		return nil, fmt.Errorf("github: decoding private key: %w", err)
	}
	block, _ := pem.Decode(keyBytes)
	if block == nil {
		return nil, fmt.Errorf("github: private key is not PEM")
	}
	parsed, err := x509.ParsePKCS1PrivateKey(block.Bytes)
	if err != nil {
		anyKey, parseErr := x509.ParsePKCS8PrivateKey(block.Bytes)
		if parseErr != nil {
			return nil, fmt.Errorf("github: parsing private key: %w", err)
		}
		var ok bool
		parsed, ok = anyKey.(*rsa.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("github: private key must be RSA")
		}
	}
	baseURL, err := parseAPIBaseURL(cfg.APIBaseURL)
	if err != nil {
		return nil, err
	}
	return &Client{appID: cfg.AppID, key: parsed, baseURL: baseURL, http: http.DefaultClient, now: time.Now}, nil
}

func (c *Client) endpoint(path string) string {
	return githubEndpoint(c.baseURL, path)
}

func base64url(data []byte) string { return base64.RawURLEncoding.EncodeToString(data) }

func (c *Client) appToken() (string, error) {
	now := c.now().UTC()
	header := base64url([]byte(`{"alg":"RS256","typ":"JWT"}`))
	payload, err := json.Marshal(map[string]any{"iat": now.Add(-30 * time.Second).Unix(), "exp": now.Add(9 * time.Minute).Unix(), "iss": c.appID})
	if err != nil {
		return "", fmt.Errorf("github: encoding app JWT: %w", err)
	}
	unsigned := header + "." + base64url(payload)
	digest := sha256.Sum256([]byte(unsigned))
	signature, err := rsa.SignPKCS1v15(rand.Reader, c.key, crypto.SHA256, digest[:])
	if err != nil {
		return "", fmt.Errorf("github: signing app JWT: %w", err)
	}
	return unsigned + "." + base64url(signature), nil
}

func (c *Client) request(ctx context.Context, method, path, authorization string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, c.endpoint(path), nil)
	if err != nil {
		return nil, fmt.Errorf("github: creating request: %w", err)
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", apiVersion)
	req.Header.Set("Authorization", "Bearer "+authorization)
	return c.http.Do(req) //nolint:gosec // G704: base URL is startup-validated operator configuration
}

// credentialOwner records whose credential authenticated the request that
// produced a response. It exists for exactly one decision — what a 401 means —
// because that is the one status whose cause depends on who supplied the
// token: the App JWT and installation tokens are this platform's, a
// fine-grained PAT is the tenant's, and the two want opposite answers.
type credentialOwner int

const (
	// platformCredential: the App JWT or an installation token this control
	// plane minted (client.go).
	platformCredential credentialOwner = iota
	// callerCredential: a fine-grained PAT the tenant supplied (pat_client.go).
	callerCredential
)

const (
	msgAppLacksAccess = "The GitHub App does not have access to that resource. Check the App's installation and its repository selection."
	msgPATLacksAccess = "That personal access token does not have access to that resource. Check its repository and permission scopes."
	msgPATRejected    = "GitHub rejected that personal access token. It may have expired or been revoked."
)

func requireSuccess(resp *http.Response) error {
	return requireSuccessFor(resp, platformCredential)
}

// requireSuccessFor turns a non-2xx GitHub response into an error carrying the
// apperr sentinel for its status class.
//
// The response *body* is still never surfaced, for the reason it never was:
// auth/token-related errors can carry sensitive diagnostics and no caller
// needs them. What used to go with it was the status class, and that is not a
// diagnostic — it is the only thing separating "the repository you named does
// not exist" from "this control plane is broken". Every non-2xx returned a
// bare fmt.Errorf wrapping no sentinel, and routes.classify's documented
// default for an error it does not recognise is 500 "internal server error".
// So POST /github/installations/{id}/sync for an installation that does not
// exist answered 500, as did a deleted ref, a repository the App cannot see,
// and a GitHub outage — four different things the caller could have acted on,
// all reported as the same thing they could not. Redacting a body does not
// require discarding the response's status class too.
func requireSuccessFor(resp *http.Response, owner credentialOwner) error {
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return nil
	}
	switch {
	case resp.StatusCode == http.StatusNotFound:
		// Every caller of this resolves something the requester named — an
		// installation id, a repository id, a ref, a commit. GitHub also
		// answers 404 rather than 403 for a private resource the credential
		// cannot see; that is deliberate on GitHub's part and is the right
		// answer to pass along unchanged.
		return upstreamError(resp.StatusCode, apperr.ErrNotFound)
	case isRateLimited(resp):
		// Checked before the plain 403 branch: GitHub spends 403 on both
		// "you may not" and "not so fast", and telling someone to widen
		// permissions they already have sends them to fix the wrong thing.
		return upstreamError(resp.StatusCode, apperr.ErrUpstreamRateLimited)
	case resp.StatusCode == http.StatusForbidden:
		message := msgAppLacksAccess
		if owner == callerCredential {
			message = msgPATLacksAccess
		}
		return upstreamError(resp.StatusCode, apperr.WithMessage(apperr.ErrForbidden, message))
	case resp.StatusCode == http.StatusUnauthorized && owner == callerCredential:
		// The tenant's own PAT was rejected — something they can see and
		// replace. Not ErrUnauthorized: that maps to 401 "You need to be
		// signed in to do that", and their platform session is fine.
		return upstreamError(resp.StatusCode, apperr.WithMessage(apperr.ErrInvalidInput, msgPATRejected))
	case resp.StatusCode >= 500:
		return upstreamError(resp.StatusCode, apperr.ErrUpstreamUnavailable)
	default:
		// A platform-credential 401 lands here and stays a 500, which is the
		// honest answer: this platform's App JWT or installation token was
		// rejected, which is a misconfiguration the caller did not cause and
		// cannot fix. So does any status GitHub has not been observed to use
		// here — an unmapped error is by definition one nobody classified.
		return fmt.Errorf("github: upstream returned HTTP %d", resp.StatusCode)
	}
}

func upstreamError(status int, sentinel error) error {
	return fmt.Errorf("github: upstream returned HTTP %d: %w", status, sentinel)
}

// isRateLimited reports whether resp is GitHub throttling rather than
// refusing. A primary rate limit is 403 or 429 with x-ratelimit-remaining
// exhausted; a secondary limit is 403 or 429 with retry-after. A bare 429 is
// taken at face value.
func isRateLimited(resp *http.Response) bool {
	if resp.StatusCode == http.StatusTooManyRequests {
		return true
	}
	if resp.StatusCode != http.StatusForbidden {
		return false
	}
	return resp.Header.Get("Retry-After") != "" || resp.Header.Get("X-RateLimit-Remaining") == "0"
}

func (c *Client) installationToken(ctx context.Context, installationID string) (string, error) {
	appToken, err := c.appToken()
	if err != nil {
		return "", err
	}
	resp, err := c.request(ctx, http.MethodPost, "/app/installations/"+url.PathEscape(installationID)+"/access_tokens", appToken)
	if err != nil {
		return "", fmt.Errorf("github: requesting installation token: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if err := requireSuccess(resp); err != nil {
		return "", err
	}
	var payload struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || payload.Token == "" {
		return "", fmt.Errorf("github: decoding installation token")
	}
	return payload.Token, nil
}

// SyncInstallation reads the App installation's repository selection and
// returns only non-secret metadata suitable for tenant-scoped persistence.
func (c *Client) SyncInstallation(ctx context.Context, tenantID, installationID string) (db.GitHubIntegration, error) {
	appToken, err := c.appToken()
	if err != nil {
		return db.GitHubIntegration{}, err
	}
	resp, err := c.request(ctx, http.MethodGet, "/app/installations/"+url.PathEscape(installationID), appToken)
	if err != nil {
		return db.GitHubIntegration{}, fmt.Errorf("github: reading installation: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if err := requireSuccess(resp); err != nil {
		return db.GitHubIntegration{}, err
	}
	var installation struct {
		Account struct {
			Login string `json:"login"`
			Type  string `json:"type"`
		} `json:"account"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&installation); err != nil {
		return db.GitHubIntegration{}, fmt.Errorf("github: decoding installation")
	}
	token, err := c.installationToken(ctx, installationID)
	if err != nil {
		return db.GitHubIntegration{}, err
	}
	repositories := make([]db.GitHubRepository, 0)
	for page := 1; ; page++ {
		resp, err := c.request(ctx, http.MethodGet, "/installation/repositories?per_page=100&page="+strconv.Itoa(page), token)
		if err != nil {
			return db.GitHubIntegration{}, fmt.Errorf("github: listing installation repositories: %w", err)
		}
		if err := requireSuccess(resp); err != nil {
			_ = resp.Body.Close()
			return db.GitHubIntegration{}, err
		}
		var payload struct {
			Repositories []struct {
				ID            int64  `json:"id"`
				FullName      string `json:"full_name"`
				DefaultBranch string `json:"default_branch"`
				Private       bool   `json:"private"`
			} `json:"repositories"`
		}
		err = json.NewDecoder(resp.Body).Decode(&payload)
		_ = resp.Body.Close()
		if err != nil {
			return db.GitHubIntegration{}, fmt.Errorf("github: decoding installation repositories")
		}
		for _, repository := range payload.Repositories {
			repositories = append(repositories, db.GitHubRepository{RepositoryID: repository.ID, FullName: repository.FullName, DefaultBranch: repository.DefaultBranch, Private: repository.Private})
		}
		if len(payload.Repositories) < 100 {
			break
		}
	}
	now := c.now().UTC().Format(time.RFC3339Nano)
	return db.GitHubIntegration{TenantID: tenantID, InstallationID: installationID, AccountLogin: installation.Account.Login, AccountType: installation.Account.Type, Repositories: repositories, CreatedAt: now, UpdatedAt: now}, nil
}

// ResolveCommit resolves ref through a fresh scoped installation token. Its
// result must be persisted on a Run before work is dispatched.
func (c *Client) ResolveCommit(ctx context.Context, installationID string, repositoryID int64, ref string) (string, error) {
	token, err := c.installationToken(ctx, installationID)
	if err != nil {
		return "", err
	}
	resp, err := c.request(ctx, http.MethodGet, "/repositories/"+strconv.FormatInt(repositoryID, 10)+"/commits/"+url.PathEscape(ref), token)
	if err != nil {
		return "", fmt.Errorf("github: resolving commit: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if err := requireSuccess(resp); err != nil {
		return "", err
	}
	var payload struct {
		SHA string `json:"sha"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || len(payload.SHA) != 40 {
		return "", fmt.Errorf("github: decoding resolved commit")
	}
	return payload.SHA, nil
}

// OpenArchive returns a streamed commit-pinned tarball. The caller owns Close.
func (c *Client) OpenArchive(ctx context.Context, installationID string, repositoryID int64, commitSHA string) (io.ReadCloser, error) {
	token, err := c.installationToken(ctx, installationID)
	if err != nil {
		return nil, err
	}
	resp, err := c.request(ctx, http.MethodGet, "/repositories/"+strconv.FormatInt(repositoryID, 10)+"/tarball/"+url.PathEscape(commitSHA), token)
	if err != nil {
		return nil, fmt.Errorf("github: downloading archive: %w", err)
	}
	if err := requireSuccess(resp); err != nil {
		_ = resp.Body.Close()
		return nil, err
	}
	return resp.Body, nil
}
