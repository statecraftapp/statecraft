import { defineConfig } from 'vite';
import { embeddedBundleConfig } from './scripts/build-embedded-bundles.ts';

export default defineConfig(embeddedBundleConfig('bundle-load-check'));
