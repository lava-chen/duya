# @duya/web

The browser uses the shared product host from `@duya/client/host`. Keep this
application limited to the browser platform adapter and loopback static serving.
Business data uses the authenticated Kernel WebSocket. The static server does
not proxy business operations or read credentials.

Build with `npm run build:web`. Run the Web tests with
`npm run -w @duya/web test:source`.
