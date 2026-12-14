// Command cloudy-all-api is the Go port of cloudy-all-api (api/index.ts): the C3 Services gateway on Fastify, shadow stage (#1882).
package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"time"

	"cloudyallapi/allapi"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8082"
	}
	host := os.Getenv("HOST")
	if host == "" {
		host = os.Getenv("BIND_HOST")
	}
	if host == "" {
		host = "0.0.0.0"
	}
	// docker HEALTHCHECK without curl or a shell: `cloudy-all-api -healthcheck http://host:port/health`
	if len(os.Args) == 3 && os.Args[1] == "-healthcheck" {
		c := &http.Client{Timeout: 5 * time.Second}
		resp, err := c.Get(os.Args[2])
		if err != nil || resp.StatusCode != 200 {
			os.Exit(1)
		}
		return
	}
	exe, _ := os.Executable()
	srv := allapi.New(allapi.Config{PeerMap: allapi.PeerMapOptions{EntryPoint: exe}})
	addr := net.JoinHostPort(host, port)
	fmt.Fprintf(os.Stderr, "C3 Services API (Go) v1.0.0 listening on %s\n", addr)
	fmt.Fprintf(os.Stderr, "Swagger UI: http://%s/docs\n", addr)
	if err := http.ListenAndServe(addr, srv); err != nil {
		fmt.Fprintln(os.Stderr, "Fatal:", err)
		os.Exit(1)
	}
}
