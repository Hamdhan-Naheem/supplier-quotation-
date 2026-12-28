import express from "express";

const host = "127.0.0.1";
const port = 3000;
const app = express();

app.disable("x-powered-by");

app.get("/health", (_request, response) => {
  response.status(200).json({ status: "ok" });
});

app.use((_request, response) => {
  response.status(404).json({ message: "Route not found" });
});

const server = app.listen(port, host);
server.once("listening", () => {
  console.log(`Supplier Quotation Assistant listening at http://${host}:${port}`);
});
