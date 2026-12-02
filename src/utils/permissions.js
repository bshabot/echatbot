// Areas of the app an admin can switch on or off per person (Settings > Staff access).
// `key` is stored in staff_access.permissions and checked in the database
// (public.has_permission) as well as in the UI, so add a new area here AND to the
// RLS policies of the tables it reads. Admins always have every permission.
export const PERMISSIONS = [
  {
    key: "signet_ap",
    label: "Signet AP",
    description: "Signet invoice match, payments, chargebacks and posting to QuickBooks",
  },
];

export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key);
