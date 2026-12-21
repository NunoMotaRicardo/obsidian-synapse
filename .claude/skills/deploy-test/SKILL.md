---
name: deploy-test
description: Build the plugin and deploy it to a test Obsidian vault for verification. Use after code changes to verify them in the real app, or when asked to deploy, test, or reload the plugin.
---

# Deploy and test the plugin

Never deploy a build that did not compile clean. If the target vault or Obsidian is not available,
stop and say so: report the in-app check as not done, never as passed.

## Pick the target

The CLI needs **Settings → General → Advanced → Command line interface** enabled in Obsidian.
Always pass `vault=`; otherwise the command targets whichever vault has focus.

| | Linux | Windows |
|---|---|---|
| Vault | `$SYNAPSE_DEV_VAULT`, default `/data/dev-obsidian/vault_test` (disposable) | `$env:SYNAPSE_DEV_VAULT`, default plugin folder `D:\nmr-obsidian\obsidian-configs\.obsidian\plugins\synapse\` (**the user's real vault**) |
| Plugin folder | `<vault>/.obsidian/plugins/claude-synapse/` | the value above is already the plugin folder |

On Linux, never write to the user's real vaults (e.g. `~/Cloud/onedrive/vault_nmr`).

## Steps

1. `npm run build`. Stop on any error.
2. Copy `main.js`, `manifest.json` and `styles.css` to the plugin folder.

   Linux:
   ```bash
   vault="${SYNAPSE_DEV_VAULT:-/data/dev-obsidian/vault_test}"
   test -d "$vault/.obsidian" || { echo "No test vault at $vault"; exit 1; }
   mkdir -p "$vault/.obsidian/plugins/claude-synapse"
   cp main.js manifest.json styles.css "$vault/.obsidian/plugins/claude-synapse/"
   ```
   Windows:
   ```powershell
   $target = if ($env:SYNAPSE_DEV_VAULT) { $env:SYNAPSE_DEV_VAULT } else { 'D:\nmr-obsidian\obsidian-configs\.obsidian\plugins\synapse\' }
   Copy-Item main.js, manifest.json, styles.css $target -Force
   ```
3. Reload the plugin.

   Linux (open the vault once with community plugins turned on first):
   ```bash
   electron43 /usr/lib/obsidian/app.asar vault=vault_test plugin:reload id=claude-synapse
   ```
   Do not use the `/usr/bin/obsidian` wrapper for CLI calls. It puts flags from
   `~/.config/obsidian/user-flags.conf` before the arguments, so Obsidian reads `-disable-gpu` as the
   command. In the "Set up CLI" dialog choose **Skip**.

   Windows: re-enable the plugin with `obsidian vault=obsidian-configs eval …`.

   If the CLI is unavailable, ask the user to toggle the plugin in **Settings → Community plugins**.
4. Check the behavior you changed. For Claude connectivity, open the Synapse panel, confirm the model
   list fills and a short chat streams. Console errors start with `[synapse]`.
5. Record what you checked, and what you could not, in the PR's **Verification** section.
