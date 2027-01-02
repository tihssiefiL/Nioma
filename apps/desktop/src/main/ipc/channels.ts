import { CHANNEL_IPC } from '@nioma/protocol'
import type { ChannelInput, ChannelModelsRequest } from '@nioma/protocol'
import type { ChannelService } from '../services/channel-service'
import type { CoreIpcRouter } from '../core/ipc-router'

export function registerChannelIpc(service: ChannelService, router: CoreIpcRouter): void {
  router.handle(CHANNEL_IPC.LIST, () => service.list())

  router.handle(CHANNEL_IPC.SAVE, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    return service.save(input as ChannelInput)
  })

  router.handle(CHANNEL_IPC.DELETE, (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    service.remove(id)
  })

  router.handle(CHANNEL_IPC.TEST, (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    return service.test(id)
  })

  router.handle(CHANNEL_IPC.MODELS, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    return service.fetchModels(input as ChannelModelsRequest)
  })
}
