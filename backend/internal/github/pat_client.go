package github

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// PATClient is the API-only client for a user-provided fine-grained PAT. It
// is deliberately independent of Client so using a PAT never requires GitHub
// App keys to be configured.
type PATClient struct {
	baseURL *url.URL
	http    *http.Client
}

// NewPATClient validates the API origin even when GitHub App support is
// disabled. The local secrets provider remains the supported test path; the
// documented KMS provider is intentionally still not implemented.
func NewPATClient(apiBaseURL string) (*PATClient, error) {
	baseURL, err := parseAPIBaseURL(apiBaseURL)
	if err != nil {
		return nil, err
	}
	return &PATClient{baseURL: baseURL, http: http.DefaultClient}, nil
}

func parseAPIBaseURL(base string) (*url.URL, error) {
	if base == "" {
		base = "https://api.github.com"
	}
	baseURL, err := url.Parse(base)
	if err != nil || baseURL.Scheme != "https" || baseURL.Host == "" || baseURL.User != nil || baseURL.RawQuery != "" || baseURL.Fragment != "" {
		return nil, fmt.Errorf("github: API base URL must be an HTTPS origin")
	}
	return baseURL, nil
}

func githubEndpoint(baseURL *url.URL, path string) string {
	relative, err := url.Parse(path)
	if err != nil {
		panic("github: internal invalid endpoint path")
	}
	copy := *baseURL
	copy.Path = strings.TrimRight(copy.Path, "/") + relative.Path
	copy.RawPath = strings.TrimRight(baseURL.EscapedPath(), "/") + relative.EscapedPath()
	copy.RawQuery = relative.RawQuery
	return copy.String()
}

func (c *PATClient) request(ctx context.Context, path, token string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, githubEndpoint(c.baseURL, path), nil)
	if err != nil {
		return nil, fmt.Errorf("github: creating PAT request: %w", err)
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", apiVersion)
	req.Header.Set("Authorization", "Bearer "+token)
	return c.http.Do(req) //nolint:gosec // G704: base URL is startup-validated operator configuration
}

func githubRepositoryPath(fullName string) (string, error) {
	owner, repository, ok := strings.Cut(fullName, "/")
	if !ok || owner == "" || repository == "" || strings.Contains(repository, "/") {
		return "", fmt.Errorf("github: invalid repository name")
	}
	return "/repos/" + url.PathEscape(owner) + "/" + url.PathEscape(repository), nil
}

// ResolveCommitWithPAT resolves ref under the caller's fine-grained PAT. It
// returns only GitHub's immutable SHA and never includes token or body data in
// errors.
func (c *PATClient) ResolveCommitWithPAT(ctx context.Context, fullName, ref, token string) (string, error) {
	repositoryPath, err := githubRepositoryPath(fullName)
	if err != nil {
		return "", err
	}
	resp, err := c.request(ctx, repositoryPath+"/commits/"+url.PathEscape(ref), token)
	if err != nil {
		return "", fmt.Errorf("github: resolving PAT commit: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	// callerCredential: the token here is the tenant's, so a 401 is theirs to
	// fix rather than an operator misconfiguration. See requireSuccessFor.
	if err := requireSuccessFor(resp, callerCredential); err != nil {
		return "", err
	}
	var payload struct {
		SHA string `json:"sha"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || len(payload.SHA) != 40 {
		return "", fmt.Errorf("github: decoding PAT resolved commit")
	}
	return payload.SHA, nil
}

// OpenArchiveWithPAT returns a stream of the immutable commit-pinned tarball.
// The caller owns Close and upstream response bodies are never returned on
// error.
func (c *PATClient) OpenArchiveWithPAT(ctx context.Context, fullName, commitSHA, token string) (io.ReadCloser, error) {
	repositoryPath, err := githubRepositoryPath(fullName)
	if err != nil {
		return nil, err
	}
	resp, err := c.request(ctx, repositoryPath+"/tarball/"+url.PathEscape(commitSHA), token)
	if err != nil {
		return nil, fmt.Errorf("github: downloading PAT archive: %w", err)
	}
	// callerCredential: the token here is the tenant's, so a 401 is theirs to
	// fix rather than an operator misconfiguration. See requireSuccessFor.
	if err := requireSuccessFor(resp, callerCredential); err != nil {
		_ = resp.Body.Close()
		return nil, err
	}
	return resp.Body, nil
}

// PATIdentity is what a fine-grained token proves about itself: the GitHub
// account it acts as, and when it stops working.
type PATIdentity struct {
	// Login is the GitHub account the token authenticates as.
	Login string
	// ExpiresAt is GitHub's own reported expiry, verbatim, or empty when the
	// token does not expire. A fine-grained PAT expires by default, and the
	// failure that causes — every project in the tenant suddenly unable to
	// read its own repository — is worth surfacing before it happens.
	ExpiresAt string
}

// tokenExpiryHeader is the response header GitHub sets on every request made
// with an expiring token. It is the only place the expiry is available: no
// API returns it in a body, because a token cannot read its own metadata.
const tokenExpiryHeader = "GitHub-Authentication-Token-Expiration"

// VerifyPAT proves a fine-grained token is live and reports who it acts as.
//
// GET /user is chosen because every fine-grained PAT can reach it regardless
// of which repositories or permissions it was scoped to — so a failure here
// means the token itself is bad, never that it was scoped narrowly. Checking
// a repository instead would conflate the two, and "your token is invalid"
// is the wrong thing to tell someone whose token is fine but does not cover
// the repository they have not chosen yet.
func (c *PATClient) VerifyPAT(ctx context.Context, token string) (PATIdentity, error) {
	resp, err := c.request(ctx, "/user", token)
	if err != nil {
		return PATIdentity{}, fmt.Errorf("github: verifying PAT: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	// callerCredential: the token here is the tenant's, so a 401 is theirs to
	// fix rather than an operator misconfiguration. See requireSuccessFor.
	if err := requireSuccessFor(resp, callerCredential); err != nil {
		return PATIdentity{}, err
	}
	var payload struct {
		Login string `json:"login"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil || payload.Login == "" {
		return PATIdentity{}, fmt.Errorf("github: decoding PAT identity")
	}
	return PATIdentity{Login: payload.Login, ExpiresAt: resp.Header.Get(tokenExpiryHeader)}, nil
}
