# swaggerui

The Swagger UI distribution that `@fastify/swagger-ui` 5.2.5 serves under `/docs/static`, embedded in the Go binary
(`go:embed`), byte for byte from the npm tarball:

| what | version | licence | where |
|---|---|---|---|
| `@fastify/swagger-ui` (index, favicons, logo, route code the Go port reimplements) | 5.2.5 | MIT | `licences/fastify-swagger-ui/LICENSE` |
| `swagger-ui-dist` (`swagger-ui-bundle.js`, `swagger-ui-standalone-preset.js`, `swagger-ui.css`, `swagger-ui.js`, ...) | 5.31.0 | Apache-2.0 | `licences/swagger-ui-dist/LICENSE`, `NOTICE` |
| third-party code inside the bundles (DOMPurify 3.2.6 under its Apache-2.0 option, MIT and BSD-3-Clause libraries) | see the lists | per list | `licences/swagger-ui-dist/swagger-ui-bundle.js.LICENSE.txt`, `swagger-ui-standalone-preset.js.LICENSE.txt` |

The parity harness (`parity/TestStaticAssetsMatchNpm`) compares every file of `static/` with the installed
`@fastify/swagger-ui` package and fails when the lockfile moves to a version this copy does not carry. To refresh the copy:
install the package version named by `package-lock.json`, copy its `static/` folder here, and update `FastifySwaggerUIVersion`
and `SwaggerUIDistVersion` in `swaggerui.go`. The licence files are copied from the tarballs of the same versions.
