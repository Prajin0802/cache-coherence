import { connectDb } from "./db.js";
import { createServer } from "./server.js";

const port = Number(process.env.PORT ?? 3001);

await connectDb();
const app = createServer();
app.listen(port, () => {
  console.log(`demo-app listening on :${port}`);
});
