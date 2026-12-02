// Sign the version statement and the latest-manifest statement.
//
// actions/attest can only put a name and a digest on a subject. The version
// statement needs downloadLocation on each subject, so this script signs the
// in-toto statements with the same Sigstore libraries that action uses.
//
// The latest reference has no digest. That URL changes at every release, and a
// digest would claim the bytes there are frozen.

import { createHash } from "node:crypto"
import { readdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { bundleToJSON } from "@sigstore/bundle"
import {
  CIContextProvider,
  DSSEBundleBuilder,
  FulcioSigner,
  RekorWitness,
} from "@sigstore/sign"

const dist = process.argv[2]
const tag = process.env.TAG
const sidecarName = process.env.SIDECAR_NAME
const versionBundle = process.env.VERSION_BUNDLE
const referenceBundle = process.env.REFERENCE_BUNDLE
const repository = process.env.GITHUB_REPOSITORY
const ref = process.env.GITHUB_REF

for (const [name, value] of [
  ["DIST", dist],
  ["TAG", tag],
  ["SIDECAR_NAME", sidecarName],
  ["VERSION_BUNDLE", versionBundle],
  ["REFERENCE_BUNDLE", referenceBundle],
  ["GITHUB_REPOSITORY", repository],
  ["GITHUB_REF", ref],
]) {
  if (!value) {
    process.stderr.write(`missing ${name}\n`)
    process.exit(1)
  }
}

if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(tag)) {
  process.stderr.write("tag must look like v1.2.3\n")
  process.exit(1)
}

const subjects = []
for (const name of (await readdir(dist)).sort()) {
  if (name === sidecarName) continue
  if (name.endsWith(".sigstore.json") || name.endsWith(".sigstore.jsonl")) continue
  const file = path.join(dist, name)
  if (!(await stat(file)).isFile()) continue
  const sha256 = createHash("sha256").update(await readFile(file)).digest("hex")
  subjects.push({
    name,
    digest: { sha256 },
    downloadLocation: `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(name)}`,
  })
}

if (subjects.length === 0) {
  process.stderr.write(`no release files in ${dist}\n`)
  process.exit(1)
}

const versionStatement = {
  _type: "https://in-toto.io/Statement/v1",
  subject: subjects,
  predicateType: "urn:version",
  predicate: { version: tag.slice(1) },
}

const referenceStatement = {
  _type: "https://in-toto.io/Statement/v1",
  subject: subjects.map(({ name, digest }) => ({ name, digest })),
  predicateType: "https://in-toto.io/attestation/reference/v0.1",
  predicate: {
    attester: {
      id: `https://github.com/${repository}/.github/workflows/release.yml@${ref}`,
    },
    references: [
      {
        name: "latest-attestation-manifest",
        downloadLocation: `https://github.com/${repository}/releases/latest/download/${encodeURIComponent(sidecarName)}`,
        mediaType: "application/jsonl",
      },
    ],
  },
}

const signer = new FulcioSigner({
  identityProvider: new CIContextProvider("sigstore"),
  fulcioBaseURL: "https://fulcio.sigstore.dev",
  timeout: 10000,
  retry: 3,
})
const bundler = new DSSEBundleBuilder({
  signer,
  witnesses: [
    new RekorWitness({
      rekorBaseURL: "https://rekor.sigstore.dev",
      fetchOnConflict: true,
      timeout: 10000,
      retry: 3,
    }),
  ],
})

async function sign(statement) {
  const bundle = await bundler.create({
    data: Buffer.from(JSON.stringify(statement)),
    type: "application/vnd.in-toto+json",
  })
  return `${JSON.stringify(bundleToJSON(bundle))}\n`
}

await writeFile(versionBundle, await sign(versionStatement))
await writeFile(referenceBundle, await sign(referenceStatement))
