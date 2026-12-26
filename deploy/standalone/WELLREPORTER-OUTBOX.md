# WellReporter native outbox integration

The WellReporter implementation in cosudm/wellxplore-app already supports native
filing approval, authorization scope, custody and response recording. The
isolated integration uses that native functionality and the IGL Gateway.
The separate action production_report.release means release into the synthetic
outbox, **not** regulatory transmission or acknowledgment.

An operator may use config/wellreporter-outbox.example.json as a template (not
an enabled configuration). Replace placeholders with a dedicated HTTPS
staging Worker, synthetic tenant, reviewed *staging-only* applicability
catalog and narrowly scoped credentials. The destination uses a pinned
IGL Ed25519 public key, distinct verifier and writer secrets, and a dedicated
D1 test database. Do not connect to wellreporter.com, existing production
previews or real regulator accounts. No default connector is enabled.

Run the opt-in cross-repository acceptance test after securely checking out
the private WellReporter staging branch beside IGL:

    IGL_WELLREPORTER_SOURCE_DIR=/absolute/path/to/wellxplore-app \
      node --test gateway/wellreporter-outbox.test.mjs

This uses the actual WellReporter native submission module and its SQL with
synthetic data, rather than the earlier standalone simulator. The IGL flow
checks delegation, applicability, exact approval, operation-bound dispatch,
independent destination verification, and signed receipt. Missing native
approval and mismatched source scope result in no release. A successful release
does not modify native filing status or fabricate a regulator acknowledgment.
The test skips by default when the private destination source is unavailable.
CI can opt in using an authorized, read-only checkout; never embed repository
credentials in workflow files.

Remote staging verification is a separate deployment gate: create the
isolated D1 and Worker, provision the synthetic fixture and both approvals,
then perform the same negative and positive acceptance tests over TLS.
Neither a local mock D1 binding nor a successful receipt is evidence of
production regulator transmission.
