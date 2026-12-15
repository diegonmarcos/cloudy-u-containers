// cloudy-all-mcp: fleet MCP router 2.0.0 (search_tools, describe_tool, call_tool, list_servers over the generated
// catalogue; the old list_tools / call stay callable, unlisted). Go port of the TypeScript router.
//
//	cloudy-all-mcp --http                 stateless Streamable HTTP on MCP_HTTP_PORT|PORT (default 3112)
//	cloudy-all-mcp                        stdio
//	cloudy-all-mcp -healthcheck URL       exit 0 when URL answers 2xx (distroless has no curl)
//	cloudy-all-mcp -sampler               continuous live parity sampler (#1874): REF_URL vs CAND_URL, log + /summary
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"cloudy-all-mcp/router"
	"cloudy-all-mcp/sampler"
	"cloudy-all-mcp/server"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func healthcheck(u string) int {
	c := &http.Client{Timeout: 5 * time.Second}
	resp, err := c.Get(u)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return 1
	}
	return 0
}

func env(k string) string { return os.Getenv(k) }

func firstNonEmpty(a ...string) string {
	for _, s := range a {
		if s != "" {
			return s
		}
	}
	return ""
}

func main() {
	hc := flag.String("healthcheck", "", "probe this URL and exit")
	httpMode := flag.Bool("http", false, "serve stateless Streamable HTTP instead of stdio")
	samplerMode := flag.Bool("sampler", false, "run the continuous parity sampler against REF_URL and CAND_URL instead of a router")
	flag.Parse()
	if *hc != "" {
		os.Exit(healthcheck(*hc))
	}
	if *samplerMode {
		os.Exit(runSampler())
	}
	logger := log.New(os.Stderr, "[cloudy-all-mcp] ", 0)
	cat, err := router.LoadCatalog(env)
	if err != nil {
		logger.Fatalf("Fatal: %v", err)
	}
	r, err := router.New(cat, router.NewClientBackend(), router.Options{SelfName: router.Self})
	if err != nil {
		logger.Fatalf("Fatal: %v", err)
	}
	cc, err := router.LoadCatalogue()
	if err != nil {
		logger.Fatalf("Fatal: %v", err)
	}
	f := router.NewFacade(cc, r)
	srv := server.New(r, f)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if !*httpMode {
		if err := srv.Run(ctx, &mcp.StdioTransport{}); err != nil {
			logger.Fatalf("Fatal: %v", err)
		}
		return
	}
	port := firstNonEmpty(env("MCP_HTTP_PORT"), env("PORT"), "3112")
	addr := net.JoinHostPort(firstNonEmpty(env("MCP_HTTP_HOST"), "0.0.0.0"), port)
	hs := &http.Server{Addr: addr, Handler: server.Handler(srv, f), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		sc, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = hs.Shutdown(sc)
	}()
	logger.Printf("listening on %s", addr)
	if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logger.Fatalf("Fatal: %v", err)
	}
}

// runSampler is the #1874 continuous parity sampler: REF_URL (TypeScript router), CAND_URL (this port), one round
// every SAMPLE_INTERVAL_S seconds (default 300), JSONL log and clock under SAMPLER_DIR (default /data), the tally on
// LISTEN (/summary, /health).
func runSampler() int {
	logger := log.New(os.Stdout, "[parity-sampler] ", log.LstdFlags|log.LUTC)
	interval := 300 * time.Second
	if v, err := strconv.Atoi(env("SAMPLE_INTERVAL_S")); err == nil && v > 0 {
		interval = time.Duration(v) * time.Second
	}
	dir := firstNonEmpty(env("SAMPLER_DIR"), "/data")
	s := sampler.New(sampler.Config{
		RefURL:    firstNonEmpty(env("REF_URL"), "http://10.0.0.6:3112"),
		CandURL:   firstNonEmpty(env("CAND_URL"), "http://10.0.0.6:3140"),
		Interval:  interval,
		LogPath:   filepath.Join(dir, "parity.jsonl"),
		StatePath: filepath.Join(dir, "state.json"),
		Logf:      logger.Printf,
	})
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if l := env("LISTEN"); l != "" {
		hs := &http.Server{Addr: l, Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
		go func() {
			if err := hs.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				logger.Printf("summary listener: %v", err)
			}
		}()
		go func() {
			<-ctx.Done()
			sc, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = hs.Shutdown(sc)
		}()
	}
	logger.Printf("sampling %s (reference) against %s every %s; clock started %s", s.Cfg.RefURL, s.Cfg.CandURL, interval, s.Summary().StartedAt)
	s.Run(ctx)
	return 0
}
