#!/usr/bin/env node
import { main } from "../src/cli.mjs";

const result = await main(process.argv.slice(2));
if (typeof result === "number") process.exitCode = result;
