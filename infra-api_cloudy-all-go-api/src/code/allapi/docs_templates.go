package allapi

// Generated from @fastify/swagger-ui 5.2.5 lib/index-html.js and lib/swagger-initializer.js with the options api/app.ts gives it
// (routePrefix /docs, no theme, no uiConfig, no initOAuth, the default logo): the two templates after every ${...} expression
// that does not depend on the request has been evaluated. The parity harness compares the served bytes with the Node service.

const indexHTMLTemplate = `<!-- HTML for static distribution bundle build -->
      <!DOCTYPE html>
      <html lang="en">
      <head>
      <meta charset="UTF-8">
      <title>Swagger UI</title>
      <link rel="stylesheet" type="text/css" href="@PREFIX@/swagger-ui.css" />
      <link rel="stylesheet" type="text/css" href="@PREFIX@/index.css" />
      
      
      <link rel="icon" type="image/png" href="@PREFIX@/favicon-32x32.png" sizes="32x32" />
      <link rel="icon" type="image/png" href="@PREFIX@/favicon-16x16.png" sizes="16x16" />
      
      </head>

      <body>
      <div id="swagger-ui"></div>
      <script src="@PREFIX@/swagger-ui-bundle.js" charset="UTF-8"> </script>
      <script src="@PREFIX@/swagger-ui-standalone-preset.js" charset="UTF-8"> </script>
      <script src="@PREFIX@/swagger-initializer.js" charset="UTF-8"> </script>
      
      </body>
      </html>
      `

const initializerTemplate = `window.onload = function () {
    function waitForElement(selector) {
      return new Promise(resolve => {
          if (document.querySelector(selector)) {
              return resolve(document.querySelector(selector));
          }

          const observer = new MutationObserver(mutations => {
              if (document.querySelector(selector)) {
                  observer.disconnect();
                  resolve(document.querySelector(selector));
              }
          });

          // If you get "parameter 1 is not of type 'Node'" error, see https://stackoverflow.com/a/77855838/492336
          observer.observe(document.body, {
              childList: true,
              subtree: true
          });
      });
    }
    function resolveUrl(url) {
      let currentHref = window.location.href;
      currentHref = currentHref.split('#', 1)[0];
      currentHref = currentHref.endsWith('/') ? currentHref : currentHref + '/';
      const anchor = document.createElement('a');
      anchor.href = currentHref + url;
      return anchor.href
    }

    const config = {}
    const resConfig = Object.assign({}, {
      dom_id: '#swagger-ui',
      deepLinking: true,
      presets: [
        SwaggerUIBundle.presets.apis,
        SwaggerUIStandalonePreset
      ],
      plugins: [
        SwaggerUIBundle.plugins.DownloadUrl
      ],
      layout: "StandaloneLayout",
      validatorUrl: null,
    }, config, {
      url: resolveUrl('./json'),
      oauth2RedirectUrl: resolveUrl('./static/oauth2-redirect.html')
    });

    const ui = SwaggerUIBundle(resConfig)

    
    if (resConfig.layout === 'StandaloneLayout') {
      // Replace the logo
      waitForElement('#swagger-ui > section > div.topbar > div > div > a').then((link) => {
        const img = document.createElement('img')
        img.height = 40
        img.src = '@LOGO@'
        img.href = resolveUrl('/')
        
        link.innerHTML = ''
        link.appendChild(img)
      })
    }

    ui.initOAuth({})
  }`
