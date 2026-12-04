// The product version, from package.json: imported (not read from disk) so a release bundle carries it inside.
import pkg from "../package.json";

export const VERSION: string = pkg.version;
