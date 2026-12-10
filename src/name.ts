// The server's name (its command, its config folder, its folder of saved outputs) and its version.

import pkg from "../package.json" with { type: "json" };

export const NAME = pkg.name;
export const VERSION = pkg.version;
