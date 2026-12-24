const problems: string[] = [];

function read(name: string, valid: (value: string) => boolean, rule: string) {
  const value = process.env[name] ?? '';
  // Name the variable only. Its value can be a secret.
  if (!value) problems.push(`${name} is missing`);
  else if (!valid(value)) problems.push(`${name} must be ${rule}`);
  return value;
}

const origins = (value: string) => value.split(',').map(origin => origin.trim());

export const config = {
  databaseUrl: read('DATABASE_URL', URL.canParse, 'a URL'),
  redisUrl: read('REDIS_URL', URL.canParse, 'a URL'),
  jwtSecret: read('JWT_SECRET', value => value.length >= 32, 'at least 32 characters long'),
  allowedOrigins: origins(read('ALLOWED_ORIGINS',
    value => origins(value).every(origin => URL.parse(origin)?.origin === origin),
    'a comma-separated list of origins such as https://app.example.com')),
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 3000),
};

if (problems.length) throw new Error(`Invalid environment: ${problems.join(', ')}`);
