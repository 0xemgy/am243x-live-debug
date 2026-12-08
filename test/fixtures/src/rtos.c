/*
 * Test fixture only (not firmware): the kernel data structures of FreeRTOS (V10/V11, single core),
 * with the same type, member and variable names as FreeRTOS tasks.c/list.h, statically
 * initialised to a scheduler snapshot with four tasks. Nothing here runs a scheduler; the
 * simulator writes the saved register contexts onto the task stacks at load time.
 */
#include <stdint.h>

#define configMAX_PRIORITIES 8
#define configMAX_TASK_NAME_LEN 16
#define STACK_WORDS 256
#define portMAX_DELAY 0xffffffffUL

typedef uint32_t TickType_t;
typedef unsigned long UBaseType_t;
typedef long BaseType_t;
typedef uint32_t StackType_t;

struct xLIST;
struct xLIST_ITEM {
    volatile TickType_t xItemValue;
    struct xLIST_ITEM *volatile pxNext;
    struct xLIST_ITEM *volatile pxPrevious;
    void *pvOwner;
    struct xLIST *volatile pvContainer;
};
typedef struct xLIST_ITEM ListItem_t;

struct xMINI_LIST_ITEM {
    volatile TickType_t xItemValue;
    struct xLIST_ITEM *volatile pxNext;
    struct xLIST_ITEM *volatile pxPrevious;
};
typedef struct xMINI_LIST_ITEM MiniListItem_t;

typedef struct xLIST {
    volatile UBaseType_t uxNumberOfItems;
    ListItem_t *volatile pxIndex;
    MiniListItem_t xListEnd;
} List_t;

typedef struct tskTaskControlBlock {
    volatile StackType_t *pxTopOfStack;
    ListItem_t xStateListItem;
    ListItem_t xEventListItem;
    UBaseType_t uxPriority;
    StackType_t *pxStack;
    char pcTaskName[configMAX_TASK_NAME_LEN];
    StackType_t *pxEndOfStack;
    UBaseType_t uxTCBNumber;
    UBaseType_t uxTaskNumber;
    UBaseType_t uxBasePriority;
    UBaseType_t uxMutexesHeld;
    uint32_t ulRunTimeCounter;
} tskTCB;
typedef tskTCB TCB_t;

#define USED __attribute__((used))
#define FILL { [0 ... STACK_WORDS - 1] = 0xa5a5a5a5u }

USED static StackType_t xStackMain[STACK_WORDS] = FILL;
USED static StackType_t xStackSensor[STACK_WORDS] = FILL;
USED static StackType_t xStackComm[STACK_WORDS] = FILL;
USED static StackType_t xStackIdle[STACK_WORDS] = FILL;

extern TCB_t xTcbMain, xTcbSensor, xTcbComm, xTcbIdle;
USED static List_t pxReadyTasksLists[configMAX_PRIORITIES];
USED static List_t xDelayedTaskList1;
USED static List_t xDelayedTaskList2;
USED static List_t xPendingReadyList;
USED static List_t xTasksWaitingTermination;
USED static List_t xSuspendedTaskList;

#define END(l) ((ListItem_t *)&(l).xListEnd)
#define EMPTY(l) { 0, END(l), { portMAX_DELAY, END(l), END(l) } }
#define ONE(l, tcb) { 1, END(l), { portMAX_DELAY, &(tcb).xStateListItem, &(tcb).xStateListItem } }
#define ITEM(l, tcb, v) { (v), END(l), END(l), &(tcb), &(l) }
#define TCB(l, self, str, prio, stack, num, wake) \
    { 0, ITEM(l, self, wake), { 0, 0, 0, &(self), 0 }, (prio), (stack), str, &(stack)[STACK_WORDS - 1], (num), (num), (prio), 0, 0 }

static List_t pxReadyTasksLists[configMAX_PRIORITIES] = {
    ONE(pxReadyTasksLists[0], xTcbIdle), EMPTY(pxReadyTasksLists[1]), ONE(pxReadyTasksLists[2], xTcbMain),
    EMPTY(pxReadyTasksLists[3]), EMPTY(pxReadyTasksLists[4]), EMPTY(pxReadyTasksLists[5]),
    EMPTY(pxReadyTasksLists[6]), EMPTY(pxReadyTasksLists[7]),
};
static List_t xDelayedTaskList1 = ONE(xDelayedTaskList1, xTcbSensor);
static List_t xDelayedTaskList2 = EMPTY(xDelayedTaskList2);
static List_t xPendingReadyList = EMPTY(xPendingReadyList);
static List_t xTasksWaitingTermination = EMPTY(xTasksWaitingTermination);
static List_t xSuspendedTaskList = ONE(xSuspendedTaskList, xTcbComm);

USED TCB_t xTcbMain = TCB(pxReadyTasksLists[2], xTcbMain, "main", 2, xStackMain, 1, 0);
USED TCB_t xTcbSensor = TCB(xDelayedTaskList1, xTcbSensor, "sensor", 3, xStackSensor, 2, 1010);
USED TCB_t xTcbComm = TCB(xSuspendedTaskList, xTcbComm, "comm", 1, xStackComm, 3, portMAX_DELAY);
USED TCB_t xTcbIdle = TCB(pxReadyTasksLists[0], xTcbIdle, "IDLE", 0, xStackIdle, 4, 0);

USED TCB_t *volatile pxCurrentTCB = &xTcbMain;
USED static List_t *volatile pxDelayedTaskList = &xDelayedTaskList1;
USED static List_t *volatile pxOverflowDelayedTaskList = &xDelayedTaskList2;
USED static volatile UBaseType_t uxCurrentNumberOfTasks = 4;
USED static volatile TickType_t xTickCount = 1000;
USED static volatile BaseType_t xSchedulerRunning = 1;

/* Kernel functions the blocked tasks are sitting in (never executed by the simulator). */
volatile uint32_t g_sensor_reading;
volatile uint32_t g_comm_rx;

__attribute__((noinline)) void vPortYield(void)
{
    __asm volatile("nop");
}

__attribute__((noinline)) void vTaskDelay(const TickType_t xTicksToDelay)
{
    volatile TickType_t xWake = xTickCount + xTicksToDelay;
    vPortYield();
    (void)xWake;
}

__attribute__((noinline)) BaseType_t xQueueReceive(void *xQueue, void *pvBuffer, TickType_t xTicksToWait)
{
    volatile uint32_t ulWaiting = (uint32_t)xTicksToWait;
    vPortYield();
    *(volatile uint32_t *)pvBuffer = ulWaiting;
    return xQueue != 0;
}

void prvSensorTask(void *pvParameters)
{
    uint32_t ulSamples = 0;
    for (;;) {
        g_sensor_reading = ulSamples++ * 3u;
        vTaskDelay(10);
    }
}

void prvCommTask(void *pvParameters)
{
    uint32_t ulRx;
    for (;;) {
        if (xQueueReceive(pvParameters, &ulRx, portMAX_DELAY)) {
            g_comm_rx += ulRx;
        }
    }
}

void prvIdleTask(void *pvParameters)
{
    for (;;) {
        __asm volatile("wfi");
    }
}
