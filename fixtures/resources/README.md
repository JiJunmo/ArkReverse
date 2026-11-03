# Resource fixtures

`input` contains owned, controlled sources: two strings (base/en_US/zh_CN), base/dark color and SVG media, xldpi media, one page profile and a rawfile. Each output has 5 IDs and 10 value variants. `compiled.json` retains two tiny official restool outputs as base64 plus its independent ResourceTable name/ID listing, not output from ArkReverse's parser.

Producer: DevEco Studio SDK restool `6.1.0.003`. V1 uses module.json without minAPIVersion; V2 uses minAPIVersion 60000020 and targetAPIVersion 60101024. These settings reproduce these fixtures and are not a universal SDK/format compatibility claim.

Reproduce: `node scripts/build-resource-fixtures.mjs`. Set `ARKREVERSE_RESTOOL` to another installation of the pinned tool. `--update` explicitly replaces the baseline. Tests consume checked-in fixtures without requiring the SDK. No proprietary application contents are checked in.
