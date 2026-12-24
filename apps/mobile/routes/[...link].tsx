// Every tastydesk:// link that is no route of its own, a pairing link too
// (tastydesk://pair?…), lands here and draws nothing: the app is drawn by
// routes/_layout.tsx and stays as it was.
export default function OpenedLink() {
  return null
}
