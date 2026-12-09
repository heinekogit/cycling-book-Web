import { supabase } from '../../lib/supabase'

const bucket = 'route-photos'
const legacyUrlPrefix = `${new URL(import.meta.env.VITE_SUPABASE_URL).origin}/storage/v1/object/public/${bucket}/`

function legacyPath(value: string): string {
  if (!value.startsWith(legacyUrlPrefix)) throw new Error('この写真の保存先は運営確認が必要です。')
  const path = value.slice(legacyUrlPrefix.length)
  if (!/^([^/?#]+|original\/[0-9]+\/[^/?#]+)$/.test(path) || path.includes('..')) {
    throw new Error('この写真の保存先は運営確認が必要です。')
  }
  return path
}

function isMissingObject(error: { status?: number; code?: string } | null): boolean {
  return error?.status === 404 || (error?.status === 400 && error.code === 'NoSuchKey')
}

async function listObjects(prefix: string): Promise<string[]> {
  const paths: string[] = []
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 100, offset })
    if (error) throw error
    for (const item of data ?? []) {
      const path = `${prefix}/${item.name}`
      if (item.id == null) paths.push(...await listObjects(path))
      else paths.push(path)
    }
    if ((data ?? []).length < 100) break
  }
  return paths
}

async function removeObjects(prefix: string, expectedPaths: string[], extraPaths: string[] = []) {
  const paths = await listObjects(prefix)
  const existingExtraPaths: string[] = []
  for (const path of extraPaths) {
    const { data, error } = await supabase.storage.from(bucket).info(path)
    if (data) existingExtraPaths.push(path)
    else if (!isMissingObject(error)) throw new Error('旧形式写真の保存先を確認できません。記録は削除していません。')
  }
  const allPaths = [...new Set([...paths, ...existingExtraPaths])]
  const visiblePaths = new Set(paths)
  const expected = [...new Set(expectedPaths)]
  for (const path of expected) {
    if (visiblePaths.has(path) || extraPaths.includes(path)) continue
    // A previous attempt may have removed the bytes and failed before the DB delete.
    // The owner still has SELECT access while the route/run row exists, so a 404
    // here means the object is already gone; any other response fails closed.
    const { data, error } = await supabase.storage.from(bucket).info(path)
    if (data || !isMissingObject(error)) {
      throw new Error('写真ファイルの一覧を確認できません。記録は削除していません。')
    }
  }
  for (let index = 0; index < allPaths.length; index += 100) {
    const { error } = await supabase.storage.from(bucket).remove(allPaths.slice(index, index + 100))
    if (error) throw error
  }
  if ((await listObjects(prefix)).length) throw new Error('写真ファイルが残っています。後でもう一度お試しください。')
  for (const path of [...new Set([...expected, ...extraPaths])]) {
    const { data, error } = await supabase.storage.from(bucket).info(path)
    if (data || !isMissingObject(error)) {
      throw new Error('写真ファイルの削除を確認できません。後でもう一度お試しください。')
    }
  }
}

async function assertOwned(table: 'routes' | 'runs', id: string | number, accountId: string | number) {
  const { data, error } = await supabase.from(table).select('id').eq('id', id).eq('account_id', accountId).maybeSingle()
  if (error) throw error
  if (!data) throw new Error('削除対象が見つからないか、権限がありません。')
}

/** Delete Storage bytes before DB rows, while the owner's Storage DELETE policy can still see the record. */
export async function deleteOwnedRecordWithPhotos(table: 'routes' | 'runs', id: string | number, accountId: string | number) {
  await assertOwned(table, id, accountId)
  const prefix = table === 'routes' ? `routes/${id}` : `runs/${accountId}/${id}`
  const expectedPaths: string[] = []
  const legacyPaths: string[] = []

  if (table === 'routes') {
    const { data, error } = await supabase.from('route_spot_photos')
      .select('image_url,thumb_url,public_image_url,run_photo_id').eq('route_id', id)
    if (error) throw error
    for (const photo of data ?? []) {
      for (const path of [photo.image_url, photo.thumb_url]) {
        if (!path) continue
        if (path.startsWith(`${prefix}/`)) { expectedPaths.push(path); continue }
        if (photo.run_photo_id && path.startsWith(`runs/${accountId}/`)) continue
        legacyPaths.push(legacyPath(path))
      }
      if (photo.public_image_url && !photo.public_image_url.startsWith(`${prefix}/`)) {
        throw new Error('公開用写真の保存先を確認するまで記録は削除しません。')
      }
      if (photo.public_image_url) expectedPaths.push(photo.public_image_url)
    }
    if (legacyPaths.length) {
      const { data: approved, error: approvalError } = await supabase.rpc('legacy_route_photo_delete_paths', {
        requested_route_id: id,
      })
      if (approvalError) throw new Error('このルートの旧形式写真は運営確認が必要です。記録は削除していません。')
      const requested = [...new Set(legacyPaths)].sort()
      const allowed = [...new Set(approved ?? [])].sort()
      if (requested.length !== allowed.length || requested.some((path, index) => path !== allowed[index])) {
        throw new Error('旧形式写真の保存先を確認できません。記録は削除していません。')
      }
    }
  } else {
    const { data: photos, error } = await supabase.from('run_photos')
      .select('id,original_path,thumbnail_path').eq('run_id', id).eq('account_id', accountId)
    if (error) throw error
    const paths = (photos ?? []).flatMap((photo) => [photo.original_path, photo.thumbnail_path].filter((path): path is string => Boolean(path)))
    for (const path of paths) {
      if (!path.startsWith(`${prefix}/`)) {
        throw new Error('この走行に旧形式の写真があります。写真の扱いを確認するまで記録は削除しません。')
      }
    }
    expectedPaths.push(...paths)
    const [{ data: derivedRoutes, error: derivedError }, { data: linkedPhotos, error: linkedError }] = await Promise.all([
      supabase.from('routes').select('id').eq('account_id', accountId).or(`source_run_id.eq.${id},promoted_from_run.eq.${id}`).limit(1),
      supabase.from('route_spot_photos').select('id').eq('run_id', id).limit(1),
    ])
    if (derivedError) throw derivedError
    if (linkedError) throw linkedError
    if (derivedRoutes?.length || linkedPhotos?.length) {
      throw new Error('この走行を使うルートがあります。先にそのルートを削除してください。')
    }
    const photoIds = (photos ?? []).map((photo) => photo.id)
    if (photoIds.length) {
      const [{ data: routePhotos, error: routeError }, { data: selections, error: selectionError }, { data: sharedOriginals, error: originalError }, { data: sharedThumbs, error: thumbError }] = await Promise.all([
        supabase.from('route_spot_photos').select('id').in('run_photo_id', photoIds).limit(1),
        supabase.from('route_photo_selections').select('route_id').in('run_photo_id', photoIds).limit(1),
        paths.length ? supabase.from('route_spot_photos').select('id').in('image_url', paths).limit(1) : Promise.resolve({ data: [], error: null }),
        paths.length ? supabase.from('route_spot_photos').select('id').in('thumb_url', paths).limit(1) : Promise.resolve({ data: [], error: null }),
      ])
      if (routeError) throw routeError
      if (selectionError) throw selectionError
      if (originalError) throw originalError
      if (thumbError) throw thumbError
      if (routePhotos?.length || selections?.length || sharedOriginals?.length || sharedThumbs?.length) {
        throw new Error('この走行の写真を使うルートがあります。先にそのルートを削除してください。')
      }
    }
  }

  await removeObjects(prefix, expectedPaths, legacyPaths)
  const { data, error } = await supabase.from(table).delete().eq('id', id).eq('account_id', accountId).select('id')
  if (error) throw error
  if (!data?.length) throw new Error('記録を削除できませんでした。')
}
