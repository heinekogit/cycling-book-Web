import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const repositoryName = process.env.GITHUB_REPOSITORY?.split('/')[1]
const customDomain = process.env.PAGES_CUSTOM_DOMAIN
const base = customDomain === 'www.cycling-book.com'
  ? '/'
  : process.env.GITHUB_ACTIONS === 'true' && repositoryName
    ? `/${repositoryName}/`
    : '/'

export default defineConfig({
  base,
  plugins: [react()],
})
