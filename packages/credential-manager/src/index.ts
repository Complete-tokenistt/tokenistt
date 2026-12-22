import { app } from "./server";
import { BIND_HOST, PORT, validateConfig } from "./config";
import { selectBackend } from "./backends";

validateConfig();
app.listen(PORT, BIND_HOST, () => {
  console.log(
    `credential-manager listening on ${BIND_HOST}:${PORT} (backend=${selectBackend().name})`,
  );
});
