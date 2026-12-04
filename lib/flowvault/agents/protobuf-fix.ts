// Import before the Hedera SDK. The Worker runtime (nodejs_compat) exposes a Node-like Buffer whose utf8Write
// doesn't match Node's, and protobufjs picks its Buffer writer whenever a Buffer exists, which corrupts every
// encoded transaction there ("length is out of range"). Without Buffer, protobufjs uses its plain Uint8Array
// writer, which is correct everywhere (Node, Workers, browsers).
import $protobuf from "protobufjs/minimal.js";

$protobuf.util.Buffer = null as unknown as typeof $protobuf.util.Buffer;
$protobuf.configure();
