# Task Whiteboard {{VERSION}}

**Using Cindy on its own?** Open `assets/task-whiteboard-{{VERSION}}.cindy`, confirm the installation in Cindy (on Windows, drag the file onto the Cindy shortcut if double-clicking does nothing), then open Task Whiteboard next to the message box. Skip the connector installer.

**Adding Codex or Antigravity?** Keep Cindy 0.1.160 or later open on this computer. The connectors require Node.js 18 or later and a locally installed client. A compatible Node runtime bundled with a desktop app can also work. Remote clients on other machines cannot use this local connection.

1. Extract the whole archive. Keep the files together.
2. On a Mac, double-click `Install.command`, or open Terminal in this folder and run `sh scripts/install.sh install`. On Windows, double-click `Install.cmd`, or run `scripts\install.cmd install` in this folder. Use `scripts\install.cmd` for every command below. To install one connector, append `--only codex` or `--only agy`.
3. Confirm the plugin prompt in Cindy if it appears. Quit and reopen the Codex desktop app after installation.
4. Run `sh scripts/install.sh status`. Open the board in the client and choose a project. Grant access only to folders you intend the agent to use.

The installer copies the runtime to `~/.cindy-whiteboard/app`, sets up the selected local clients and may replace older connector entries. It backs up matching legacy configuration before removal. The internal identifier `cindy-whiteboard` keeps existing connections compatible. Each approved client can read and change the corresponding board. An agent may send board content to its model.

To update, repeat these steps with the new package. To remove a connector, run `sh scripts/install.sh uninstall --only codex` or replace `codex` with `agy`. Omit `--only` to remove both. This preserves board data and project grants. Revoke permissions separately before uninstalling if needed. Manage the host plugin in Cindy.

See the [illustrated guide](guide/README.md) for examples.
