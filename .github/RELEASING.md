# Packaging

Work in a clean checkout on a Mac with Node 24, Python 3.10 or later and the Cindy plugin packaging tools available. Nothing here publishes a release.

1. Match the manifest, helper, connector and release notes to the intended version. Run the tests described in CONTRIBUTING.md. Use a clean test profile and synthetic boards.
2. Run `node tools/check-release.cjs`. This checks local documentation links, English presentation, the example inputs, saved blocks and the presence of the media files. Review the actual screenshots and recordings separately. A successful file check alone cannot certify the UI.
3. Run `node tools/market.cjs` once to stage the host plugin under `outputs/market/task-whiteboard`. The destination must be new or empty. Inspect the file list before packing.
4. Use Cindy's local plugin packager on that directory. Choose **pack** only. Keep the resulting .cindy file outside the source plugin directory.
5. Run `python3 tools/package-release.py PATH_TO_PLUGIN.cindy`. This compares every archive entry to the current source, stages the plugin and the macOS and Windows packages under `dist/<version>/` and calculates SHA-256 hashes. It refuses to replace a previous release directory.
6. Check the hashes from inside the release directory with `shasum -a 256 -c SHA256SUMS.txt`. Extract and test the archive separately. Confirm the packaged copy of the plugin matches the standalone one.

Before distributing anything, review the license and third-party notices, the actual artifacts, account and visibility. Release attachments belong outside the source tree.
