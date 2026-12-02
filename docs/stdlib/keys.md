# Keys

A `Key` tool signs with a key that a pipeline or an agent can use but never see. The key stays in the macOS Keychain, 1Password or Halo's own environment, and is read inside the runtime at each call. Models, tool results, traces, recordings, paused runs, approval questions and Studio only ever see a signature, a public key, or `valid`.

```halo
tool Release : Key(source: "keychain", alg: "Ed25519")
  & Match("data", "release [0-9]+\\.[0-9]+\\.[0-9]+: .{1,500}")

policy Signing : AllowTools("Release.sign") & ApproveTools("Release.sign")

agent Publisher [anthropic/claude-sonnet-4-5] equips Release requires Signing

pipeline SignRelease(notes: String) -> Result:
  notes |> Publisher.sign(tools: [Release])
```

```bash
halo keys generate Release    # a new Ed25519 key, made inside Halo, into the Keychain
halo keys public Release      # its public half (PEM and JWK), for whoever checks the signatures
```

## The rule

> A key leaves Halo only as a signature, or as its public half.

There is no method that returns a key, no argument that changes which key signs, and no setting that takes a key's value.

## `Key`

Each `Key` declaration is one key.

| Setting | Means |
|---|---|
| `alg:` | **Required.** `"Ed25519"`, `"ES256"` (P-256), `"RS256"` (RSA, at least 2048 bits) or `"HS256"` (a shared secret, at least 32 bytes). A key of another type or size is refused |
| `source:` | **Required.** `"keychain"` (macOS), `"1password"` (with `op:`), `"env"`, or `"mock"` (a test key made fresh for each process) |
| `item:` | The name the source stores it under (default: the declaration's name) |
| `op:` | For `"1password"`: the reference, `"op://<vault>/<item>/<field>"` |
| `serve: true` | The key may be used under `halo serve` or `halo mcp`, where anyone who can start a run could have it sign. A `mock` key needs no `serve:` |

Settings are read as written: `Env.X`, a name, or a `{{placeholder}}` is an error, so nothing a run is given can choose the key.

### Sources

| Source | The key comes from | Stored with |
|---|---|---|
| `keychain` | `security find-generic-password -s halo-keys -a <item> -w` | `halo keys generate` or `halo keys add`. The item trusts no app, so macOS asks before anything, Halo included, reads it |
| `1password` | `op read <op:>` | 1Password |
| `env` | `HALO_KEY_<ITEM>`. Halo takes these out of its environment when it starts, as it does wallet values, so no command, package or `Env.X` sees them later. Naming one anywhere else (`Env.HALO_KEY_X`, `Bash(env: [...])`, `Remote(secrets: [...])`) is an error, and a `.env` file holding one is refused | Your environment |
| `mock` | A key made for this process | Nothing |

A key is a PEM private key (PKCS#8, PKCS#1 or SEC1; `\n` written as two characters works) or base64 PKCS#8. An HS256 key is the secret itself. Encrypted PEMs and OpenSSH keys aren't read. `security` and `op` are started with a small environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, and `OP_*` for `op`), never Halo's keys.

## Methods

| Method | Returns | Effect |
|---|---|---|
| `sign(data:, encoding:)` | `{ signature, alg, kid, encoding }` | `external` |
| `verify(data:, signature:, encoding:)` | `{ valid, alg, kid }` | `read` |
| `public_key()` | `{ alg, kid, pem, jwk }`; refused for HS256, whose only half is the secret | `read` |

- `data` is the exact text to sign, or a file the run holds. Without it, the pipeline value is signed. An object or a list is refused: sign the bytes that will be sent, not a serialization Halo chose.
- `encoding` is `"base64url"` (the default), `"base64"` or `"hex"`.
- An ES256 signature is JOSE's 64-byte `r||s`; an Ed25519 key's JWK says `alg: "EdDSA"`.
- `kid` names the key without revealing it: the first 16 hex characters of the SHA-256 of the public key, or for HS256 of an HMAC of a fixed label with the secret.
- A signature that doesn't decode is `valid: false`, never an error. HS256 is compared in constant time.

Any other method or argument is refused. If a result were ever to hold the key, the call fails with `KEY_INCIDENT` and returns nothing.

## Limiting what gets signed

A signature speaks for you, so `sign` is `external`: `ApproveEffects(external)` asks a person first, `AllowEffects(read)` leaves an agent only `verify` and `public_key`, and `halo plan` lists an unapproved `sign` under "acts on the world without asking". [Tool rules](./tools.md#rules-on-a-tool-s-arguments) hold for every caller: `Match("data", ...)` limits what can be signed, `Fixed("data", ...)` pins it.

## `halo keys`

| Command | Does |
|---|---|
| `halo keys list [files]` | Each `Key`: its algorithm, source, and whether its key is there (`--json`). Never a key |
| `halo keys generate <Name>` | Makes a new key inside Halo and stores it in the Keychain. Prints only its `kid` and public half. Not for HS256, whose secret someone else must also hold |
| `halo keys add <Name>` | Stores a key typed at a hidden prompt, or a PEM piped in with `--stdin`, after checking it fits `alg:`. Kept as one line of PKCS#8, handed to `security` on its standard input |
| `halo keys public <Name>` | The public half (PEM and JWK) and `kid` (`--json`) |
| `halo keys remove <Name>` | Removes the key from the Keychain |

`generate` and `add` won't replace a stored key without `--force`. For `env` and `1password` keys, `add` says where to put the key instead.

## Limits

- A key read as a string can't be wiped from Halo's memory, so it can end up in swap or a core dump.
- The `env` source has the [wallet's limit](./wallet.md#limits): Bun keeps the environment it started with for a process started without an explicit one. Use the Keychain or 1Password on a machine you share with other software.
- Anything running as you can run `security` or `op` too; the Keychain prompt and 1Password's approval are the guard.
- Not yet: keys in files, ssh-agent, JWTs, and signing requests on HTTP tools (`auth:`). The design and threat model are in `proposals/keys-and-signing.md`.
