package main

import (
	"bytes"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	aerospikeplugin "orby/plugins/aerospike"
	redisplugin "orby/plugins/redis"
)

func knownPluginTools() map[string]bool {
	tools := map[string]bool{}
	for _, name := range []string{
		aerospikeplugin.New().Metadata().Name,
		redisplugin.New().Metadata().Name,
	} {
		tools[name] = true
	}
	return tools
}

func runCLI(args []string) (handled bool, err error) {
	if len(args) == 0 {
		return false, nil
	}
	switch args[0] {
	case "backup":
		fs := flag.NewFlagSet("backup", flag.ContinueOnError)
		outPath := fs.String("out", "", "output backup archive path")
		passphrase := fs.String("passphrase", "", "optional encryption passphrase")
		if err := fs.Parse(args[1:]); err != nil {
			return true, err
		}
		store, err := newJSONStateStore(knownPluginTools())
		if err != nil {
			return true, err
		}
		target := *outPath
		if target == "" {
			stamp := time.Now().UTC().Format("20060102-150405")
			if *passphrase != "" {
				target = fmt.Sprintf("orby-backup-%s.orby.enc", stamp)
			} else {
				target = fmt.Sprintf("orby-backup-%s.tar.gz", stamp)
			}
		}
		var buf bytes.Buffer
		if err := store.ExportBackup(*passphrase, &buf); err != nil {
			return true, err
		}
		if err := writeFileAtomic(target, buf.Bytes(), 0o600); err != nil {
			return true, err
		}
		fmt.Printf("backup saved to %s (%d bytes)\n", target, buf.Len())
		return true, nil

	case "restore":
		fs := flag.NewFlagSet("restore", flag.ContinueOnError)
		inPath := fs.String("in", "", "input backup archive path")
		passphrase := fs.String("passphrase", "", "optional decryption passphrase")
		if err := fs.Parse(args[1:]); err != nil {
			return true, err
		}
		if *inPath == "" {
			return true, fmt.Errorf("usage: orby restore --in <backup-file> [--passphrase ...]")
		}
		data, err := os.ReadFile(*inPath)
		if err != nil {
			return true, err
		}
		store, err := newJSONStateStore(knownPluginTools())
		if err != nil {
			return true, err
		}
		summary, _, err := store.RestoreBackup(data, *passphrase)
		if err != nil {
			return true, err
		}
		fmt.Printf("restored %d admins, %d profiles, %d connections, %d scripts\n",
			summary.AdminCount, summary.ProfileCount, summary.ConnCount, summary.ScriptCount)
		return true, nil
	}
	return false, nil
}

func main() {
	if handled, err := runCLI(os.Args[1:]); handled {
		if err != nil {
			log.Fatal(err)
		}
		return
	}
	port, err := resolvePort(os.Args[1:], os.Getenv("PORT"))
	if err != nil {
		log.Fatal(err)
	}
	app, err := newServer()
	if err != nil {
		log.Fatal(err)
	}
	defer app.Close()
	host := os.Getenv("HOST")
	if host == "" {
		host = "0.0.0.0"
	}
	address := net.JoinHostPort(host, strconv.Itoa(port))
	server := &http.Server{
		Addr:              address,
		Handler:           app,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       2 * time.Minute,
	}
	fmt.Printf("orby listening on http://%s\n", address)
	if err := server.ListenAndServe(); err != nil {
		log.Fatal(err)
	}
}
