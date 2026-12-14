/**
 * 계정 그룹의 슬롯 렌더 범위 계산.
 *
 * 중복 등록/이전 오류 등으로 활성 배정이 max_slots를 초과하면 slot_number가 max_slots 이상인
 * 행이 생긴다. 화면에서 max_slots까지만 순회하면 그 행들이 조용히 사라지고 슬롯 배지만
 * 7/6처럼 늘어나 원인 파악이 어렵다. 실제 배정된 최대 슬롯 번호까지 범위를 넓혀 초과분도
 * 반드시 노출시킨다.
 *
 * 정원 밖의 "빈" 자리는 배정 가능한 슬롯이 아니므로, 호출부에서 배정이 없는 i >= max_slots는
 * 빈 슬롯 행으로 만들지 않아야 한다.
 */
/**
 * 그룹의 마스터 배정을 찾는다.
 *
 * 서버 normalizeSlots 와 같은 기준이다: 1번 슬롯(slot_number 0)의 배정이 마스터이고,
 * 1번 슬롯이 비어 있을 때만 type이 'master'인 행을 마스터로 본다. 마스터였던 사용자가
 * 하위 슬롯으로 내려가 type 표시만 남은 경우에도 마스터가 둘로 보이지 않게 한다.
 */
export function findMasterAssignment<T extends {
    type?: string | null;
    slot_number?: number | null;
    is_active?: boolean | null;
    is_deleted?: boolean | null;
}>(
    assignments?: T[] | null
): T | undefined {
    const list = (assignments || []).filter(a => a.is_deleted !== true);
    const firstSlot = list.filter(a => (a.slot_number ?? -1) === 0);
    return (
        firstSlot.find(a => a.is_active !== false) ??
        firstSlot[0] ??
        list.find(a => a.type === 'master')
    );
}

export function getSlotRenderCount(acc: {
    max_slots: number;
    order_accounts?: { slot_number?: number | null }[] | null;
}): number {
    const maxAssigned = (acc.order_accounts || []).reduce(
        (max, oa) => Math.max(max, (oa.slot_number ?? 0) + 1),
        0
    );
    return Math.max(acc.max_slots, maxAssigned);
}

/**
 * 배정 이동 대화상자에 "이동 가능 계정"으로 보여 줄 그룹인지 판단한다.
 *
 * - 빈 슬롯이 있어야 한다.
 * - 활성 마스터가 있는 그룹만 보여 준다. 마스터가 없는 그룹(6칸이 모두 빈 그룹 포함)은
 *   운영 중인 그룹이 아니므로 이동 대상으로 제시하지 않는다.
 * - 단, 이동하려는 배정이 속한 그룹은 항상 포함한다. 마스터가 삭제되어 비어 있는 1번
 *   슬롯으로 옮겨 마스터를 직접 지정하는 경로가 여기이기 때문이다.
 */
export function isMoveTargetAccount(
    acc: {
        max_slots: number;
        used_slots: number;
        order_accounts?: {
            id: string;
            type?: string | null;
            slot_number?: number | null;
            is_active?: boolean | null;
            is_deleted?: boolean | null;
        }[] | null;
    },
    movingAssignmentId?: string
): boolean {
    if (acc.used_slots >= acc.max_slots) return false;
    if (movingAssignmentId && acc.order_accounts?.some(oa => oa.id === movingAssignmentId)) return true;
    const master = findMasterAssignment(acc.order_accounts);
    return !!master && master.is_active !== false;
}
