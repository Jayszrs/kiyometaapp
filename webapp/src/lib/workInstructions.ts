import type { OrderRecord, Product } from "../App";
import type { WorkInstructionData } from "../components/WorkInstructionDocument";

export function workInstructionData(order: OrderRecord, product?: Product | null): WorkInstructionData {
  return {
    client: order.client,
    productName: order.productName,
    productNumber: product?.productNumber ?? "",
    orderNumber: order.orderNumber,
    orderDate: order.orderDate.replace(/-/g, "/"),
    deliveryDate: order.deliveryDate.replace(/-/g, "/"),
    quantity: order.quantity,
    tasks: (product?.tasks ?? []).filter(task => task.content.trim()).map((task, index) => ({
      content: task.content,
      completed: Boolean(order.completedTasks?.[index]),
    })),
  };
}
