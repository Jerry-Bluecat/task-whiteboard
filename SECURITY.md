# Security

## Report a vulnerability

Do not post details in a public issue. If this repository's **Security** tab offers **Report a vulnerability**, use it. If it does not, open an issue that asks for a private contact and says nothing about the problem itself.

Include the version, the steps, and what an attacker could do. Use made-up data, and never attach files from `~/.cindy-whiteboard`.

Security fixes go into the latest version. No response time is guaranteed.

## What is protected

- The helper listens on a private Unix socket, not a network port. On Windows it uses a local named pipe with a random name, stored in your user folder.
- Connector requests are signed, expire within 30 seconds and cannot be replayed.
- Every request checks the exact project folder and client against your permissions.
- Keys and permission files are readable only by your account. On a Mac the connector checks this each time. On Windows it relies on the access rules of your user folder: administrators can read them too, and so can anyone you have given access to that folder. The connector does not check those rules.
- File access stays inside the project. Hidden files, `..` paths and symbolic links are refused. If an allowed project folder is later replaced by a link, Codex and Antigravity lose access until you allow the real folder.
- Scripts and programs are never opened from the board.

## What is not protected

- **Other accounts on a shared Windows PC.** The connector does not verify the program behind the named pipe, and this has not been tested with two accounts. Use it only on a PC whose accounts you trust.
- **Other programs running as you.** They can read the same files, including the connector keys.
- **Allowed agents.** They can change the board without asking each time. Allow only projects and clients you trust.
- **Text on the board.** A board, file or link can contain instructions meant to mislead an agent. The manual tells agents to treat it as information, but no such rule is a complete defense.
- **Downloaded packages.** `SHA256SUMS.txt` shows that a file is complete. It is not a signature and does not prove who made it.
