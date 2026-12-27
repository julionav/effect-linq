import { defineConfig } from "vite-plus";
import { linq } from "./src/vite.ts";

export default defineConfig({
  plugins: [linq()],
  pack: {
    entry: {
      index: "src/index.ts",
      vite: "src/vite.ts",
      compiler: "src/compiler.ts",
      register: "src/register.ts",
      bun: "src/bun.ts",
      "bun/register": "src/bun-register.ts",
    },
    dts: true,
    exports: true,
  },
  test: {
    testTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: "postgres",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/sqlite/**"],
          globalSetup: ["tests/global-setup.ts"],
        },
      },
      {
        // the tests that both databases have to pass, and those of SQLite alone
        extends: true,
        test: {
          name: "sqlite",
          include: [
            "tests/{differential,filters,index,insert-from,json,lambda-sql,query,review,session,sharing,sql,upsert,write}.test.ts",
            "tests/sqlite/**/*.test.ts",
          ],
          env: { LINQ_TEST_DIALECT: "sqlite" },
        },
      },
    ],
  },
  lint: {
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
  fmt: {},
});
