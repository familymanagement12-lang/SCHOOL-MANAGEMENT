const path = require('path');
const dotenv = require('dotenv');

const loadLocalEnvironment = ({ cwd = process.cwd(), env = process.env } = {}) => {
  const backendDir = path.resolve(__dirname, '../..');
  const repositoryDir = path.resolve(backendDir, '..');
  const candidates = [
    path.resolve(cwd, '.env.local'),
    path.resolve(repositoryDir, '.env.local'),
    path.resolve(backendDir, '.env'),
    path.resolve(repositoryDir, '.env'),
  ];
  const existing = Array.from(new Set(candidates)).filter((file) => require('fs').existsSync(file));
  for (const file of existing) {
    dotenv.config({ path: file, override: false, processEnv: env });
  }
  return existing;
};

module.exports = { loadLocalEnvironment };
