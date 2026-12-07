import type { NextConfig } from 'next';
const config: NextConfig = {
  poweredByHeader: false,
  distDir: process.env.NEXT_DIST_DIR || '.next',
  outputFileTracingExcludes: {
    '/*': [
      './data/**/*',
      './.next-e2e/**/*',
      './.next-build/**/*',
      './backups/**/*',
      './test-results/**/*',
      './playwright-results/**/*',
      './playwright-report/**/*',
    ],
  },
  devIndicators: false,
  serverExternalPackages: [
    '@electric-sql/pglite',
    'pg',
    'bullmq',
    'ioredis',
    '@fal-ai/client',
    // 链接读取 drives the user's own Edge / Chrome; never bundle it.
    'playwright-core',
  ],
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          {
            key: 'Content-Security-Policy',
            value: `default-src 'self'; script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self' ws: wss:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`,
          },
        ],
      },
    ];
  },
};
export default config;
