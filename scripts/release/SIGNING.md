# Signing a version

Only the project owner does this, on their own computer. Every installation refuses a version without the owner's signature, even if someone takes over the GitHub account.

## Once, before the first release

1. Create the key on a USB drive, or in a folder outside any repository and outside the cloud:
   `node scripts/release/generate-key.mjs E:\levitate\owner.pem`
2. Create a second one, the spare, in another physical place and with another passphrase.
3. Put both public keys in `UPDATE_PUBLIC_KEYS` and the repository address in `REPOSITORY_URL`, in `packages/shared/src/release.ts`. While either is empty, the update button does not exist.
4. Anyone who installed an earlier version has to install the first signed one from the zip, by hand.

## For each version

1. Raise the version in the four `package.json` files, in `packages/shared/src/protocol.ts` and in `manifest.json`, and create the tag. CI builds the zip and the checksum and keeps them as an artifact of the run. It does not sign or publish.
2. On your computer, at the same tag, build the zip too: `npm ci` and `npm run package:test`. Compare the SHA-256 of both. If they differ, do not sign; find out why.
3. Run the leak guard with your list of terms: `node scripts/release/leak-gate.mjs --terms <file> --zip <package.zip>`.
4. Write the notes, up to six short lines per language: `{ "pt": ["..."], "en": ["..."] }`.
5. Sign: `node scripts/release/sign-package.mjs --key E:\levitate\owner.pem --zip <package.zip> --notes <notes.json>`. Read the list of permissions that it shows.
6. Create the release with the tag `v<version>` and attach the zip, `levitate-update.json` and the checksum. Mark it as "latest": that is the one installations read.

## If something goes wrong

| What happened | What it means | What to do |
| :--- | :--- | :--- |
| The main key was lost | Nobody gets a new version until you sign with the spare. | With the spare, sign a version that brings the spare and a new key. |
| Both were lost | Current installations will never update through the button again. They keep working. | Create another key and say so in the README: the next version is installed from the zip. |
| The key leaked | It is not enough by itself: whoever has it must also publish in the repository. | Change the password and revoke access on GitHub. With the spare and `--change-key`, sign a version that no longer brings the leaked key. Warn people: whoever does not update still accepts the old key. |
| The key and the GitHub account were taken | Whoever has both can install a program on the computer of anyone who clicks to update. | Warn people outside GitHub, right away, so that nobody updates. Then a new key and installation from the zip. |
| A bad version went out | Whoever updated can go back in "About". | Sign another with a higher number. An equal or lower version is refused. |

A key cannot be cancelled remotely: each installation trusts the ones that came inside it.
