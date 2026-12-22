# Create an opening and credits

[Project home](../README.md) · [Game](../game/README.md) · [Work log](TRACKING.md)

A district can have an opening, credits, both or neither. The opening uses the actual building geometry in the first tiles. The credit reel introduces contributors and connects to the source records for the scene the player opened.

## Try a complete example

After [setup](../README.md#build-your-first-district) run `./city play harbor`. Open [the harbor](http://127.0.0.1:8000/?intro=3&time=13:30&speed=1) and let the view move from the tower to the streets. Click **Who made it?** to see the credits.

To author your own files, start from a copy of the second district. Run from the repository root with a new study directory. Substitute your own approved public name and roles for the example team.

```sh
cp -R examples/orchard ../orchard-study
./city build ../orchard-study/area.json
./city intro orchard --list
./city intro orchard --target building-osm-way-109 \
  --title "Orchard Grove" --bearing 175 \
  --greeting "05:00=Good morning" --greeting "11:00=Welcome" \
  --greeting "18:00=Good evening" --out ../orchard-study/intro.json
./city credits orchard --author "Orchard Studio" --role "City design" \
  --card "Research=Local history group" --card "Playtesting=The walking club" \
  --out ../orchard-study/credits.json
```

Add these two fields to `../orchard-study/area.json`. Paths resolve beside the area file. The generators refuse to overwrite existing files. Edit the profiles directly for later changes.

```json
{
  "intro_file": "intro.json",
  "credits_file": "credits.json"
}
```

```sh
./city play ../orchard-study/area.json
```

For distribution, stop the preview and run `./city package orchard-tiles --engine --out ../orchard-game`. The [release guide](DEPLOY.md) explains how to serve the package. Title and credit fields are public. Keep personal notes and unapproved names out of both profiles.

## Direct the opening

![The opening title appears behind the real tower geometry in the fictional harbor](harbor-opening.jpg)

Start with a built version 1 scene. The list ranks custom models first, then building height, with a stable ID for ties. Omitting `--target` proposes the first building. A ranking cannot tell you whether a neighbouring roof blocks the view. Review the shot before publishing. A landmark wider than it is tall stands whole from the first frame. The builder measures its footprint.

The [intro profile](../examples/harbor/intro.json) contains a title, local greetings and one to eight camera shots. A clock with a date and time zone is required. The most recent greeting carries into the next interval, including across midnight. Use the local language when appropriate.

| Field | How to adjust it |
| --- | --- |
| `target` | Pick a building from `--list`. The builder derives its position, ground elevation and model or building height on each rebuild. |
| `bearing` | Move around the building clockwise from north, in degrees. |
| `distance`, `eye`, `aim` | Express the camera distance, eye height and aim height in building heights. For example, `distance: 4` puts the eye four building heights away in plan. |
| `title_y`, `greeting_y`, `offset` | Place the lettering relative to the frame. Vertical positions start at the top. Horizontal offset is measured from the centre. See [the allowed ranges](../harness/opening_board.py). |
| `absence_days` | Default 14. Set to 0 for every eligible visit. Multiple shots rotate between visits. |

Use `?intro=3` to replay, also after a refresh, or `?intro=0` to bypass it. Tap, scroll or press a key to skip. Survey views, explicit camera links and reduced-motion preferences bypass the sequence. Check a narrow window, morning and evening, and a return visit. The player can enter the map if a selected tile does not arrive. For a full municipality the [opening tools](MUNICIPAL.md#choose-a-command) also support landmark scoring and a composition board.

## Credit people and sources

The [original profile](../examples/harbor/credits.json) still supports ordered `cards`. For separate sections use `groups` in place of `cards`. Each nonempty group contains rows with a role, a display name and an optional public HTTPS link. Omit unused groups.

```json
{
  "version": 1,
  "author": "A. Example",
  "role": "District design",
  "groups": {
    "people": [["Station roofs", "B. Example", "https://example.org/studio"]],
    "tools": [["Survey processing", "Example tool"]],
    "data": [["Street geometry", "Example Survey"]],
    "thanks": [["Early feedback", "The harbour community"]]
  }
}
```

Set `authorUrl` only with permission. Keep `cityRepository` public or omit it. Optional `year`, `cityLicense` and `cityLicenseUrl` describe original city artwork. Set both licence fields together. Explain edits in `adaptation`. Source terms and software notices remain in **Data & licences**. Without a reel the game opens this register directly.

### Automatic public credits

Vite supplies the display rows to the lazy credits module. Normal builds work offline with [reviewed defaults](../configs/contributors.json) and any matching snapshot under `generated/public-credits/`. Run `CREDITS_REFRESH=1 npm --prefix game run build` to refresh it. Main CI does this during packaging. The build reads public merged PRs targeting main from GitHub without authentication and verifies each engine merge against the engine revision. Full checkouts use local ancestry. Shallow checkouts use paginated public commit history for the exact revision. An unavailable source retains verified rows. Release hosts can set `CREDITS_REQUIRE_SNAPSHOT=1` during refresh to stop publication if no compatible saved snapshot is available.

A host with `tyaicoon.lock` and `.tyaicoon` imports `buildCredits(root)` from the linked engine's `game/scripts/lib/credit-build.mjs` in its async Vite config. Define `__CREDIT_PEOPLE__` as the JSON-encoded result. The host's `configs/contributors.json` supplies the public city repository as `repository` (owner/repo) and an optional `policy`. Public city credits follow that project's accepted work. Never use private Git logs. Keep private contributions out unless a person has approved a public entry in the local profile.

[PR preferences](../CONTRIBUTING.md#your-game-credit) are optional. The policy maps GitHub logins to approved names, HTTPS links, roles, aliases and exclusions (`hidden`). Agreed names and links take precedence. An explicit role in a later PR can update the role. Repeat submissions without new fields retain the latest supplied values by PR number. Hidden entries suppress all aliases. Review exceptions when changing the engine pin.

Open `?intro=0&credits=1` or **Who made it?**. Scroll, tab through the names, use the arrows to skip sections or choose **Play credits**. Playback ends at the last section. Focus, touch or wheel input pauses it. Reduced motion keeps the manual reader. Check **Back to map**, Escape and the last licence on a narrow phone. Record approvals and omissions in the [work log](TRACKING.md).

## Repeat the browser check

After [building a harbor release](../game/README.md#check-a-change), run `node game/scripts/smoke.mjs ../harbor-check output/harbor --harbor --traffic --intro` in Chrome with hardware acceleration. This checks all three camera phases, a clickable story, moving traffic, credits and the source register. Software-rendered CI checks the regular game and credits with the opening disabled.
