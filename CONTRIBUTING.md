# Contributing to Tyaicoon

Start with the [quick start](README.md#build-your-first-district). For a bug report, include your operating system, Python version, command, expected result and the smallest synthetic input that reproduces the problem. Remove tokens, local paths and private data from logs.

## Bring a fix back from your project

If you or your coding agent solved a problem that could come up in another city, feel free to [open a pull request](https://github.com/shalenchanka/Tyaicoon/compare). A single bug fix is worth sharing. You can skip the issue and go straight to a PR.

Start a branch from the latest `main` in your fork. Bring over the reusable code and a small fictional example that shows the change. Target `shalenchanka/Tyaicoon` → `main`. Tell us what used to happen, what happens now and which checks you ran. If you're working with a coding agent, the [agent guide](AGENTS.md) covers what to share.

## Change the harness

1. Choose a stage in [area_pipeline.py](harness/area_pipeline.py). Keep geographic choices and measurements in an area profile or a source adapter.
2. Declare the slots the stage reads and writes. Keep cached state JSON-compatible. A stage may run with a cold cache or reuse a previous result.
3. Add a test with a small synthetic example. For a schema change, check the feature split in [scene_tiles.py](harness/scene_tiles.py) and update the [format guide](docs/SCENES.md).
4. Submit a pull request describing the visible output or changed data and how you checked it.

## Check the result

Install the extra survey and city dependencies with `.venv/bin/python -m pip install -r requirements-city.txt` and the engine with `npm --prefix game ci`.

```sh
.venv/bin/python -m unittest discover -s tests
npm --prefix game test
./city build harbor --tiles --preview
./city build harbor --tiles --preview
./city verify harbor-tiles --against harbor
./city build orchard --tiles --no-stage-cache
./city verify orchard-tiles --against orchard
```

Inspect the preview and compare scene hashes across the repeated harbor builds. When you intentionally change the example or drawing, update `docs/harbor.svg` with the newly generated preview. Explain any change in appearance. For roofs, compare the ordinary blocks, waterfront warehouses and the tower at the same scale.

Keep real downloads and caches outside Git. Only contribute code and examples you have the right to distribute under the [project license](LICENSE).

For browser or scene changes, follow the [engine checks](game/README.md#check-a-change). Verify the normal game camera and the selected object as well as file integrity. For source adapters, exercise the [offline city study](docs/MUNICIPAL.md#try-the-city-tools-offline) and add a small fictional fixture. Keep provider-specific assumptions in a profile.

## Your game credit

After a public PR merges into main, games can credit your public GitHub handle and profile once they use that version. Optional lines in the PR description let you choose a public credit. Use one line per field and describe only the work in this PR.

```text
Credit name: A. Example
Credit link: https://example.org/artist
Credit role: Station roofs and platforms
```

Omit any line to keep earlier preferences. Use a public HTTPS page without credentials or tracking parameters. Never include contact details. Put `Credit: hide` on its own line to opt out across your merged work, or ask a maintainer to suppress your entry. Automated accounts should use `Credit: tool`. Reviewers check the description against the change and record agreed exceptions and aliases in [the public credit policy](configs/contributors.json). List tools, models and acknowledgements separately.
