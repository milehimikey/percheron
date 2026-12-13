# UmaDB's protocol

`umadb.proto` is UmaDB's own gRPC definition, copied unchanged from
[umadb-io/umadb](https://github.com/umadb-io/umadb)
(`umadb-proto/proto/v1/umadb.proto`). The build generates the client the
ledger service uses from it.

UmaDB is licensed under MIT or Apache-2.0, at your choice. The MIT notice is
in `LICENSE-MIT` beside this file.

To take a newer protocol, replace `umadb.proto` with the upstream file and
build. The service uses `Read`, `Subscribe`, `Append` and `Head` only.
