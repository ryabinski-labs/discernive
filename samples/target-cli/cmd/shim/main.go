// Command target-cli-shim runs the Mode B HTTP test harness for tasks-cli.
// It is not part of the CLI under test — see internal/shim's package doc
// and samples/target-cli/README.md.
package main

import (
	"log"
	"net/http"
	"os"
	"time"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/shim"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "7103"
	}
	cliPath := os.Getenv("TASKS_CLI_BIN")
	if cliPath == "" {
		cliPath = "/app/tasks-cli"
	}

	h := shim.New(cliPath, 10*time.Second)
	addr := ":" + port
	log.Printf("target-cli-shim listening on %s, invoking %s (test harness — see README.md)", addr, cliPath)
	if err := http.ListenAndServe(addr, h.Routes()); err != nil {
		log.Fatal(err)
	}
}
