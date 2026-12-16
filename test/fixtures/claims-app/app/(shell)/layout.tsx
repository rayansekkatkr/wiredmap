import { prisma } from "@/lib/db";

export default async function ShellLayout({ children }: { children: React.ReactNode }) {
  return <main data-users={await prisma.user.count()}>{children}</main>;
}
