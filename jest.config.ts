import type { Config } from 'jest';

const config: Config = {
  moduleFileExtensions: ['ts', 'js', 'json'],
  rootDir: '.',
  roots: ['<rootDir>/src'],
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    '^.+\\.(t|j)s$': '<rootDir>/test/jest-transformer.cjs',
  },
  transformIgnorePatterns: [
    '[\\\\/]node_modules[\\\\/](?!(?:@nestjs|fontkit|brotli|dfa|restructure|unicode-properties|unicode-trie|linebreak|png-js)[\\\\/])',
  ],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  collectCoverageFrom: [
    'src/**/*.(t|j)s',
    '!src/generated/**',
    '!src/main.ts',
    '!src/**/*.module.ts',
  ],
  coverageDirectory: './coverage',
  testEnvironment: 'node',
};

export default config;
