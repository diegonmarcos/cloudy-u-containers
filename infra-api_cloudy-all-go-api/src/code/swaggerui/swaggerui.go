// Package swaggerui carries the Swagger UI distribution that @fastify/swagger-ui 5.2.5 serves under /docs/static, byte for byte,
// taken from the npm tarball (its static/ folder is swagger-ui-dist 5.31.0 plus the package's own favicons and logo). The
// licences of the bundle (Apache-2.0 for swagger-ui, MIT for @fastify/swagger-ui, the third-party notices listed in
// swagger-ui-bundle.js.LICENSE.txt) are kept next to it in licences/. The parity harness compares every file with the
// installed npm package, so a drifting copy fails the build.
package swaggerui

import (
	"embed"
	"io/fs"
	"sort"
)

//go:embed static
var staticFS embed.FS

//go:embed licences
var licenceFS embed.FS

// Version names what is vendored.
const (
	FastifySwaggerUIVersion = "5.2.5"
	SwaggerUIDistVersion    = "5.31.0"
)

// ModTimeMS is the modification time npm gives every extracted file (1985-10-26T08:15:00Z, pacote's fixed mtime), in
// milliseconds: @fastify/send derives Last-Modified and the weak ETag from it, so the Go port serves the same values.
const ModTimeMS int64 = 499162500000

// Static returns the content of one file of the static folder.
func Static(name string) ([]byte, bool) {
	b, err := staticFS.ReadFile("static/" + name)
	if err != nil {
		return nil, false
	}
	return b, true
}

// StaticNames lists the files of the static folder.
func StaticNames() []string {
	var out []string
	_ = fs.WalkDir(staticFS, "static", func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			out = append(out, p[len("static/"):])
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// Licences lists the vendored licence files.
func Licences() []string {
	var out []string
	_ = fs.WalkDir(licenceFS, "licences", func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			out = append(out, p[len("licences/"):])
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// Licence returns one licence file.
func Licence(name string) ([]byte, bool) {
	b, err := licenceFS.ReadFile("licences/" + name)
	return b, err == nil
}
