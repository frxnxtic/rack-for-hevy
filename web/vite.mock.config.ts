import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config";
import { mockApi } from "./mock/plugin";

export default mergeConfig(base, defineConfig({ plugins: [mockApi()], server: { proxy: {} } }));
