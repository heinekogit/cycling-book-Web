-- Return only legacy objects that the current route account may remove.
-- This function does not delete data. The Web client removes objects before
-- deleting the route, so a failed Storage operation leaves the route intact.
create or replace function public.legacy_route_photo_delete_paths(requested_route_id bigint)
returns text[] language plpgsql security definer set search_path to '' as $$
declare
  route_account uuid;
  photo record;
  raw_value text;
  object_path text;
  result_paths text[] := array[]::text[];
begin
  select account_id into route_account from public.routes where id = requested_route_id;
  if route_account is null or auth.uid() is null
     or route_account::text <> public.current_account_id() then
    raise exception 'Route not found or not owned' using errcode = '42501';
  end if;

  for photo in
    select p.id, p.user_id, p.image_url, p.thumb_url
    from public.route_spot_photos p where p.route_id = requested_route_id
  loop
    foreach raw_value in array array[photo.image_url, photo.thumb_url] loop
      if raw_value is null then continue; end if;
      if raw_value like 'routes/' || requested_route_id::text || '/%' then continue; end if;
      -- Run photographs remain owned by the run and are handled separately.
      if raw_value like 'runs/' || route_account::text || '/%' then continue; end if;
      if raw_value !~ '^https://[^/]+/storage/v1/object/public/route-photos/[^?#]+$' then
        raise exception 'Unsupported legacy photo URL' using errcode = '22023';
      end if;
      object_path := split_part(raw_value, '/storage/v1/object/public/route-photos/', 2);
      if object_path !~ '^([^/]+|original/[0-9]+/[^/]+)$'
         or object_path like '../%' or object_path like '%/../%'
         or (object_path like 'original/%' and split_part(object_path, '/', 2) <> requested_route_id::text) then
        raise exception 'Unsupported legacy object path' using errcode = '22023';
      end if;
      if not exists (
        select 1 from public.users u
        where u.id = photo.user_id and u.account_id = route_account
      ) then
        raise exception 'Legacy photo contributor needs review' using errcode = '42501';
      end if;
      if exists (
        select 1 from storage.objects o
        where o.bucket_id = 'route-photos' and o.name = object_path
          and o.owner_id is distinct from photo.user_id::text
      ) then
        raise exception 'Legacy Storage owner differs' using errcode = '42501';
      end if;
      if exists (
        select 1 from public.route_spot_photos other
        where other.id <> photo.id and (
          other.image_url = raw_value or other.thumb_url = raw_value
          or other.image_url = object_path or other.thumb_url = object_path
          or split_part(other.image_url, '/storage/v1/object/public/route-photos/', 2) = object_path
          or split_part(other.thumb_url, '/storage/v1/object/public/route-photos/', 2) = object_path
        )
      ) or exists (
        select 1 from public.run_photos rp
        where rp.bucket_id = 'route-photos' and
          (rp.original_path = object_path or rp.thumbnail_path = object_path)
      ) then
        raise exception 'Legacy object is shared' using errcode = '23503';
      end if;
      if not object_path = any(result_paths) then result_paths := array_append(result_paths, object_path); end if;
    end loop;
  end loop;
  return result_paths;
end;
$$;

revoke all on function public.legacy_route_photo_delete_paths(bigint) from public, anon;
grant execute on function public.legacy_route_photo_delete_paths(bigint) to authenticated;
