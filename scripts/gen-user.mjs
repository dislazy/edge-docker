#!/usr/bin/env node
// 生成多用户账号：PBKDF2 哈希 + 可执行 SQL
// 用法：
//   node scripts/gen-user.mjs <用户名> <密码>
//   node scripts/gen-user.mjs alice 'my-secret' | pbcopy
// 把输出的 SQL 粘贴到 EdgeOne PG SQL 编辑器执行即可。

const ITERATIONS = 100000;

function bytesToBase64Url(bytes) {
  let binary = "";
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" },
    key,
    256,
  );
  return `pbkdf2$${ITERATIONS}$${bytesToBase64Url(salt)}$${bytesToBase64Url(new Uint8Array(bits))}`;
}

async function main() {
  const [username, password] = process.argv.slice(2);
  if (!username || !password) {
    console.error("用法: node scripts/gen-user.mjs <用户名> <密码>");
    process.exit(1);
  }
  if (/\s/.test(username)) {
    console.error("用户名不能包含空白字符");
    process.exit(1);
  }

  const hash = await hashPassword(password);
  const sql = `insert into public.docker_users (username, password_hash)
values (${sqlQuote(username)}, ${sqlQuote(hash)})
on conflict (username) do update set password_hash = excluded.password_hash;`;

  console.log("-- 用户: " + username);
  console.log(sql);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
