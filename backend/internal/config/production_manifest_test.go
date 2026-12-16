package config

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

// The production deployments and this package disagreed twice, and both times
// the disagreement only surfaced as a crash-looping pod in production.
//
// The first time, a guard was added requiring AUTH_ALLOWED_EMAILS in
// production. cmd/dispatcher shares config.Load with cmd/api, so it inherited
// the requirement, and infra/kubernetes/production/runner.yml grew the variable
// with a comment explaining that the dispatcher "does not use it".
//
// The second time, a guard was added requiring MAIL_MODE=smtp in production.
// The same inheritance applied, nobody added the variable, and the dispatcher
// died at boot with `MAIL_MODE must be "smtp" when APP_ENV=production, got
// "console"`. Because the dispatcher is what claims queued runs, the visible
// effect was not an error page — every run simply sat at `queued` forever while
// the API stayed green and the dashboard looked idle.
//
// Nothing connected the two halves. The config tests all construct their own
// environments, so they prove what the loader does with a map that no
// deployment has to match; the deployment manifests are just YAML that no Go
// test reads. A rule could be added on one side and violated on the other
// indefinitely, and the only place the contradiction was ever reported was a
// container's stderr.
//
// So read the real manifests and run their real environments through the real
// loader. Any guard added to this package from now on is checked against what
// production will actually set, in the same commit, before it can ship.

// productionManifests maps each manifest to the loader the process it describes
// actually calls. Getting this pairing wrong is the bug under test, so it is
// stated explicitly rather than inferred.
var productionManifests = []struct {
	file      string
	container string
	delivery  mailDelivery
}{
	{file: "api.yml", container: "api", delivery: deliversMail},
	{file: "runner.yml", container: "runner", delivery: sendsNoMail},
}

// envsubstValues stands in for the values the deploy workflow substitutes with
// envsubst before piping each manifest to kubectl. The values only have to be
// well-formed; this test is about which variables are set, not what they hold.
var envsubstValues = map[string]string{
	"API_IMAGE":            "example.dkr.ecr.us-east-1.amazonaws.com/discernive/api:git-0000000",
	"RUNNER_IMAGE":         "example.dkr.ecr.us-east-1.amazonaws.com/discernive/runner:git-0000000",
	"AWS_ACCOUNT_ID":       "000000000000",
	"AWS_REGION":           "us-east-1",
	"TABLE_NAME":           "discernive-production-table",
	"EVIDENCE_BUCKET_NAME": "discernive-production-evidence-0000",
	"DNSCOVE_ZONE_ID":      "Z0000000000000",
}

var envsubstPattern = regexp.MustCompile(`\$\{([A-Z_]+)\}`)

func TestProductionManifestsSatisfyTheLoaderTheirProcessCalls(t *testing.T) {
	for _, manifest := range productionManifests {
		t.Run(manifest.file, func(t *testing.T) {
			env := containerEnv(t, manifest.file, manifest.container)

			if env["APP_ENV"] != "production" {
				t.Fatalf("%s sets APP_ENV=%q, so this test would not exercise any production guard at all", manifest.file, env["APP_ENV"])
			}

			if _, err := loadFor(fakeLookup(env), manifest.delivery); err != nil {
				t.Fatalf("the environment %s gives container %q does not load:\n  %v\n\n"+
					"This is the shape of failure that only ever appeared as a crash-looping pod.\n"+
					"Either the manifest is missing a variable this package now requires, or the\n"+
					"guard should not apply to this process — if it is the latter, exempt the\n"+
					"process in config.go rather than setting a variable it does not use.",
					manifest.file, manifest.container, err)
			}
		})
	}
}

// The check above is only worth anything if it is reading a real environment.
// An extraction that silently returned nothing would pass it against an empty
// map, in the exact way an earlier checkov gate passed by scanning an empty
// mount.
func TestProductionManifestEnvExtractionFindsRealVariables(t *testing.T) {
	for _, manifest := range productionManifests {
		t.Run(manifest.file, func(t *testing.T) {
			env := containerEnv(t, manifest.file, manifest.container)

			if len(env) < 3 {
				t.Fatalf("only extracted %d variables from %s container %q (%v); the loader check is passing on an environment that is not really there", len(env), manifest.file, manifest.container, env)
			}
			for name, value := range env {
				if strings.Contains(value, "${") {
					t.Errorf("%s: %s still holds an unsubstituted placeholder %q; add it to envsubstValues so this test sees what production sees", manifest.file, name, value)
				}
			}
		})
	}
}

// containerEnv returns the environment a named container is given by a
// manifest, with envsubst placeholders resolved.
//
// Variables delivered by envFrom.secretRef are deliberately not included: this
// test asserts that a deployment can start from what it declares plus its
// secrets, and it cannot read the secrets. A guard that requires a value only
// ever supplied by a secret would need its own coverage — say so here rather
// than weakening this.
func containerEnv(t *testing.T, file, container string) map[string]string {
	t.Helper()

	path := filepath.Join("..", "..", "..", "infra", "kubernetes", "production", file)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}

	substituted := envsubstPattern.ReplaceAllStringFunc(string(raw), func(match string) string {
		name := envsubstPattern.FindStringSubmatch(match)[1]
		if value, ok := envsubstValues[name]; ok {
			return value
		}
		// Leave it in place: TestProductionManifestEnvExtractionFindsRealVariables
		// reports it, which is more useful than substituting a guess.
		return match
	})

	// A manifest file holds several documents and only one of them is the
	// Deployment, so decode them one at a time.
	type manifestDoc struct {
		Kind     string `yaml:"kind"`
		Metadata struct {
			Name string `yaml:"name"`
		} `yaml:"metadata"`
		Spec struct {
			Template struct {
				Spec struct {
					Containers []struct {
						Name string `yaml:"name"`
						Env  []struct {
							Name  string `yaml:"name"`
							Value string `yaml:"value"`
						} `yaml:"env"`
					} `yaml:"containers"`
				} `yaml:"spec"`
			} `yaml:"template"`
		} `yaml:"spec"`
	}

	decoder := yaml.NewDecoder(strings.NewReader(substituted))
	for {
		var doc manifestDoc
		err := decoder.Decode(&doc)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("decoding %s: %v", path, err)
		}
		if doc.Kind != "Deployment" {
			continue
		}
		for _, c := range doc.Spec.Template.Spec.Containers {
			if c.Name != container {
				continue
			}
			env := make(map[string]string, len(c.Env))
			for _, e := range c.Env {
				env[e.Name] = e.Value
			}
			return env
		}
	}

	t.Fatalf("no container %q in a Deployment in %s", container, path)
	return nil
}
