import { NextResponse, type NextRequest } from 'next/server'

import canonicalOpenApiSchema from '../../../lib/openapi-chatgpt.json'
const PUBLIC_ACTION_ORIGIN_ENV = process.env.PUBLIC_ACTION_ORIGIN || process.env.PUBLIC_BASE_URL

const resolvePublicActionOrigin = (request: NextRequest): string => {
  const configured = String(PUBLIC_ACTION_ORIGIN_ENV || '').trim()
  if (!configured) return request.nextUrl.origin
  const parsed = new URL(configured)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    throw new Error('PUBLIC_ACTION_ORIGIN must be an absolute origin without credentials, path, query, or fragment.')
  }
  if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) {
    throw new Error('PUBLIC_ACTION_ORIGIN must use HTTPS outside loopback.')
  }
  return parsed.origin
}

const createMastermindSchema = (publicActionOrigin: string) => {
  const schema = structuredClone(canonicalOpenApiSchema) as Record<string, unknown>
  schema.servers = [{ url: publicActionOrigin }]
  const components = schema.components && typeof schema.components === 'object' && !Array.isArray(schema.components)
    ? schema.components as Record<string, unknown>
    : {}
  schema.components = { ...components, schemas: components.schemas && typeof components.schemas === 'object' && !Array.isArray(components.schemas) ? components.schemas : {} }

  return schema
}

export async function GET(request: NextRequest) {
  const schema = createMastermindSchema(resolvePublicActionOrigin(request))

  return NextResponse.json(schema, {
    headers: { 'Cache-Control': 'public, max-age=60' }
  })
}
