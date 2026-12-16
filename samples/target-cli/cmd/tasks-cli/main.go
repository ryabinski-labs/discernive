// Command tasks-cli is the fixture CLI target — see
// samples/target-cli/README.md for what it is and its planted defects.
package main

import (
	"os"

	"github.com/ryabinski-labs/discernive/samples/target-cli/internal/cli"
)

func main() {
	os.Exit(cli.Run(os.Args[1:], os.Stdout, os.Stderr))
}
