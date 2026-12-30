import { loadConfig } from "./config.js";
import { buildApp } from "./proxy/app.js";

const config = loadConfig();
const { app, watcher } = await buildApp({ config });

watcher.start();

const stop = async (): Promise<void> => {
  watcher.stop();
  await app.close();
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());

await app.listen({ port: config.PORT, host: "0.0.0.0" });
