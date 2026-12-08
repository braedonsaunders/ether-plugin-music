# Music test fixtures

`qobuz-recordings.json` retains the matching and playback fields from Qobuz
responses in [qobuz-dl-go v0.1.0](https://pkg.go.dev/github.com/tikhonp/qobuz-dl-go@v0.1.0/qobuzdltest),
under `qobuzdltest/testdata/api`. The selected responses are
`album-get-0634904080853`, `catalog-search-tracks`, `track-get-20273753`, and
the `track-getFileUrl` responses for tracks 20273753 and 34202904. Signed URLs
are replaced with an inert fixture string. Test account fields, player bundle
seeds, and simulated errors use fabricated values.

Run the TypeScript suite with `node --test src/*.test.ts`. The Ether CLI reads
`fixtures.json` when running `ether plugin test .`.
