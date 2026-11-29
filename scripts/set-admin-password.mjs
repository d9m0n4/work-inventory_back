import crypto from "node:crypto";
import fs from "node:fs/promises";
import process from "node:process";

if (!process.stdin.isTTY)
  throw new Error(
    "Run this command in a terminal to enter the password without echo",
  );
process.stdout.write("Пароль администратора: ");
process.stdin.setRawMode(true);
process.stdin.resume();
let password = "";
for await (const chunk of process.stdin) {
  const char = chunk.toString();
  if (char === "\u0003") process.exit(1);
  if (char === "\r" || char === "\n") break;
  if (char === "\u007f") password = password.slice(0, -1);
  else password += char;
}
process.stdin.setRawMode(false);
process.stdin.pause();
process.stdout.write("\n");
if (password.length < 6) throw new Error("Используйте не менее 14 символов");
const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(password, salt, 64).toString("hex");
const envPath = ".env";
const content = await fs.readFile(envPath, "utf8");
const updated = content.replace(
  /^ADMIN_PASSWORD_HASH=.*$/m,
  `ADMIN_PASSWORD_HASH=scrypt$${salt}$${hash}`,
);
await fs.writeFile(envPath, updated, { mode: 0o600 });
console.log(
  "Хэш пароля записан в .env. Сам пароль не сохранялся и не выводился.",
);
