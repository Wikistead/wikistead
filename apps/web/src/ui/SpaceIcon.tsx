import { Avatar } from "./Avatar";

// Space icon: a rounded-square chip on the shared Avatar. Shows the uploaded image, else initials from
// the space name. The colour is seeded from the space id, so renaming keeps it.
export function SpaceIcon({ id, name, image, size = 20, ...rest }: { id: string; name: string; image?: string | null; size?: number; "data-testid"?: string }) {
  return <Avatar shape="rounded" name={name} seed={id} src={image} size={size} data-testid={rest["data-testid"]} />;
}
