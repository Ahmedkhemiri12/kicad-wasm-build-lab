# Electronics lab API and classroom service

Run this entry point on the isolated Linux CI runner after installing the lab's locked dependencies and preparing the pinned PCBJam checkout.

    node --import tsx src/service.ts

Set the following environment variables in the CI job. The database, object store, signing key, and scratch paths belong to the electronics lab.

| Environment variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Explicit PostgreSQL URL with a database, username, and password. |
| `ELECTRONICS_LAB_SCHEMA` | Dedicated schema. The service applies its control-plane and classroom migrations at startup. |
| `ELECTRONICS_LAB_HOST` | Explicit bind address. Use `127.0.0.1` for the HTTP qualification. |
| `ELECTRONICS_LAB_PORT` | HTTP(S) listen port. Port `0` reserves an ephemeral runner port. |
| `ELECTRONICS_LAB_ORIGIN` | Exact browser origin for WebSocket upgrades. For an ephemeral loopback listener use `http://127.0.0.1:0`. |
| `ELECTRONICS_LAB_JWT_SECRET` | Shared signing key for the REST and classroom gateway. Supply at least 32 bytes through the runner environment. |
| `ELECTRONICS_LAB_UPSTREAM` | Path to the pinned PCBJam and pcbjam-shared checkout for the classroom codec. |
| `ELECTRONICS_LAB_SCRATCH` | Writable codec build directory. |
| `ELECTRONICS_LAB_OBJECT_DRIVER` | `file` or `s3`. |

For the file driver, set `ELECTRONICS_LAB_OBJECT_DIR`. For MinIO or another S3-compatible service, set `ELECTRONICS_LAB_S3_ENDPOINT`, `ELECTRONICS_LAB_S3_BUCKET`, `ELECTRONICS_LAB_S3_ACCESS_KEY`, and `ELECTRONICS_LAB_S3_SECRET_KEY`. Optional settings are `ELECTRONICS_LAB_S3_REGION` and `ELECTRONICS_LAB_S3_PREFIX`. The S3 client uses path-style requests.

The HTTP listener accepts loopback binding. For direct HTTPS set `ELECTRONICS_LAB_TLS_CERT` and `ELECTRONICS_LAB_TLS_KEY` to the certificate and key file paths and set the matching HTTPS origin.

The API requires a signed Bearer JWT. The WebSocket transport accepts a signed token in the Hocuspocus authentication frame at `/api/v1/classroom/ws`. Both check the same revocation table and current project membership. A trusted identity process constructs tokens through `JwtAuthority`. Token issuance has no HTTP route.

CI can call `startLabService(options)` directly and await `close()` to release the listener, gateway, object-store client, and PostgreSQL pool.
