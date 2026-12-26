# Contributing

Bug reports and ideas are welcome in [Issues](https://github.com/kitepon/kitetab/issues). Use public pages or made-up data: never paste tokens, private URLs or page contents. Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

Before a pull request (Node.js 22+):

```sh
npm ci
npm test
```

Tests use a fake Chrome. Keep the design in [docs/design.md](docs/design.md) in step with behaviour changes. For the add-on, see [packages/extension-mcp/CONTRIBUTING.md](packages/extension-mcp/CONTRIBUTING.md).
