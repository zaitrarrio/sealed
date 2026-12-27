/** Keep the destinations legible at phone widths without shipping an icon font. */
const icons = {
  Home: "M3 10l9-7 9 7v10H3V10m6 10v-7h6v7",
  Send: "M22 2 2 10l8 4 4 8 8-20ZM10 14 22 2",
  Transfer: "M4 8h15l-4-4m5 12H5l4 4",
  Inbox: "M3 14l3-10h12l3 10v6H3zM3 14h5l2 3h4l2-3h5",
  Contacts: "M15 20v-2c0-2.8-2.6-4.5-6-4.5S3 15.2 3 18v2m6-9a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm7-7a3.5 3.5 0 0 1 0 7m1 3q4 1 4 6",
  Devices: "M13 17H3V4h17v4M7 20h6m3-9h5v10h-5z",
  Vaults: "M4 4h16v16H4zM12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm0-2v2m0 6v2m3-5h2m-10 0h2",
  Review: "M12 2 4 5v6q0 7 8 11 8-4 8-11V5zM8.5 11.5l2.5 2.4 4.5-5",
  Invite: "M12 5v14M5 12h14",
  Lock: "M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3",
};

export function NavItem({ name, count = 0 }: { name: keyof typeof icons; count?: number }) {
  return <>
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>
    <span>{name}</span>
    {count > 0 && <span className="workspace-count" aria-hidden="true">{count > 99 ? "99+" : count}</span>}
  </>;
}
