import { listOrders } from "@/lib/orders";
import { OrderList } from "@/components/barrel";

export default async function ShopPage() {
  await listOrders();
  return <OrderList />;
}
