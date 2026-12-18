import { readFileSync, writeFileSync } from "node:fs";
var b64 = readFileSync(new URL("./og-dk-dark.png", import.meta.url)).toString("base64");
var out = "const BIN = atob(\"" + b64 + "\");\nexport const OG_IMAGE: Uint8Array = Uint8Array.from(BIN, (c) => c.charCodeAt(0));\n";
writeFileSync(new URL("../src/og-image.ts", import.meta.url), out);
console.log("og-image.ts written, bytes=" + out.length);
