<template>
  <div class="officecraft-app">
    <iframe
      ref="frame"
      class="officecraft-frame"
      :src="src"
      :title="$gettext('OfficeCraft')"
      allow="clipboard-read; clipboard-write; fullscreen"
    />
  </div>
</template>

<script setup lang="ts">
// Hosts OfficeCraft's browser build in an iframe on this same origin and talks to it through the
// bridge in officecraft/src/host.rs (`?host=parent`):
//   officecraft:ready  -> we send officecraft:open { name, bytes }
//   officecraft:save   { name, saveAs, bytes } -> the opened file (same name) is saved through
//                      AppWrapper (ETag conflict handling); any other name (Export as PDF,
//                      Save As) is written next to it in the same folder
//   officecraft:dirty  { dirty } -> guards leaving the page
//   officecraft:failed { error } -> shown as an error message
import { computed, nextTick, onBeforeUnmount, onMounted, PropType, ref, unref } from 'vue'
import { Resource, SpaceResource } from '@opencloud-eu/web-client'
import { AppConfigObject, useClientService, useMessages } from '@opencloud-eu/web-pkg'
import { useGettext } from 'vue3-gettext'

const props = defineProps({
  resource: { type: Object as PropType<Resource>, required: true },
  space: { type: Object as PropType<SpaceResource>, required: true },
  applicationConfig: {
    type: Object as PropType<AppConfigObject>,
    required: true,
    default: (): AppConfigObject => undefined
  },
  currentContent: { type: [ArrayBuffer, String] as PropType<ArrayBuffer | string>, required: true },
  isReadOnly: { type: Boolean, required: true },
  isDirty: { type: Boolean, required: true }
})
const emit = defineEmits(['update:currentContent', 'save', 'close'])

const { $gettext } = useGettext()
const { showMessage, showErrorMessage } = useMessages()
const clientService = useClientService()

const frame = ref<HTMLIFrameElement>()
const editorDirty = ref(false)
// A file created empty from the "New" menu: OfficeCraft names a new document itself, so its first
// save with the same extension belongs to this file whatever name it carries.
const createdEmpty = ref(false)

const src = computed(() => {
  const base = (props.applicationConfig?.url as string) || '/craft/officecraft/'
  const url = new URL(base, window.location.origin)
  url.searchParams.set('host', 'parent')
  return url.pathname + url.search
})

const ext = (name: string) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '')

function toBytes(content: ArrayBuffer | string): ArrayBuffer {
  if (content instanceof ArrayBuffer) return content
  if (!content) return new ArrayBuffer(0)
  return new TextEncoder().encode(content).buffer as ArrayBuffer
}

function post(message: Record<string, unknown>) {
  unref(frame)?.contentWindow?.postMessage(message, window.location.origin)
}

function sendFile() {
  const bytes = toBytes(props.currentContent)
  createdEmpty.value = bytes.byteLength === 0
  // Structured clone copies the buffer; AppWrapper keeps its own as the saved state.
  post({ type: 'officecraft:open', name: props.resource.name, bytes })
}

// A copy never replaces a file that is already there (a .odt, .rtf or .xlsm saves as a .docx or
// .xlsx copy, which may exist): it takes "name (2).ext", and keeps writing to that one for the rest
// of the session, so saving again updates the copy instead of making another.
const copyNames = new Map<string, string>()

async function exists(path: string): Promise<boolean> {
  try {
    await clientService.webdav.getFileInfo(props.space, { path } as Resource)
    return true
  } catch (e) {
    const err = e as { statusCode?: number; response?: { status?: number } }
    if (err?.statusCode === 404 || err?.response?.status === 404) return false
    throw e
  }
}

async function saveCopy(name: string, bytes: ArrayBuffer) {
  const folder = props.resource.path.split('/').slice(0, -1).join('/')
  let chosen = copyNames.get(name)
  if (!chosen) {
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const suffix = dot > 0 ? name.slice(dot) : ''
    chosen = name
    for (let i = 2; await exists(`${folder}/${chosen}`); i++) chosen = `${stem} (${i})${suffix}`
    copyNames.set(name, chosen)
  }
  await clientService.webdav.putFileContents(props.space, { path: `${folder}/${chosen}`, content: bytes })
  showMessage({ title: $gettext('Saved %{name} next to %{file}', { name: chosen, file: props.resource.name }) })
}

async function onSave(name: string, bytes: ArrayBuffer) {
  if (props.isReadOnly) {
    showErrorMessage({ title: $gettext('This file is read-only'), errors: [] })
    return
  }
  const own = props.resource.name
  const sameFile = name === own || (unref(createdEmpty) && ext(name) === ext(own))
  try {
    if (sameFile) {
      createdEmpty.value = false
      emit('update:currentContent', bytes)
      await nextTick()
      emit('save')
    } else {
      await saveCopy(name, bytes)
    }
  } catch (e) {
    console.error(e)
    showErrorMessage({ title: $gettext('Could not save %{name}', { name }), errors: [e as Error] })
  }
}

async function onMessage(event: MessageEvent) {
  if (event.origin !== window.location.origin || event.source !== unref(frame)?.contentWindow) return
  const m = event.data
  if (!m || typeof m.type !== 'string' || !m.type.startsWith('officecraft:')) return
  switch (m.type) {
    case 'officecraft:ready':
      sendFile()
      break
    case 'officecraft:save':
      await onSave(String(m.name || props.resource.name), m.bytes as ArrayBuffer)
      break
    case 'officecraft:dirty':
      editorDirty.value = !!m.dirty
      break
    case 'officecraft:failed':
      showErrorMessage({ title: $gettext('OfficeCraft could not start'), errors: [new Error(m.error || '')] })
      break
  }
}

function guardUnload(e: BeforeUnloadEvent) {
  if (unref(editorDirty)) {
    e.preventDefault()
    e.returnValue = ''
  }
}

// OpenCloud's top-bar Save button can't work for this app and stays greyed out: AppWrapper enables
// it only when the content it holds differs from the file, and OfficeCraft hands content over only
// when it saves itself. Marking the file dirty without the real bytes would let AppWrapper's
// "Unsaved changes" dialog write stale content, so the button is hidden instead (OfficeCraft has
// its own Save, and Ctrl+S works inside it). Newer OpenCloud web versions let an app register a
// "flush content" hook (`onRegister:onFlushContentCallback`) that AppWrapper awaits before it saves,
// which would make a real button possible: re-check after an OpenCloud upgrade.
const hideSave = document.createElement('style')
hideSave.setAttribute('data-officecraft', 'hide-save')
hideSave.textContent = '#app-save-action{display:none !important}'

// Ctrl/Cmd+S with the focus outside the frame (the top bar, say) asks OfficeCraft to save, instead
// of the browser's "Save page as". Inside the frame the keystroke never reaches this page. (A
// keystroke made up here is ignored by the frame once it has lost focus, so the frame is asked.)
function onPageKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 's' || e.key === 'S')) {
    e.preventDefault()
    post({ type: 'officecraft:save-request' })
  }
}

onMounted(() => {
  window.addEventListener('message', onMessage)
  window.addEventListener('beforeunload', guardUnload)
  window.addEventListener('keydown', onPageKey)
  document.head.appendChild(hideSave)
})
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  window.removeEventListener('beforeunload', guardUnload)
  window.removeEventListener('keydown', onPageKey)
  hideSave.remove()
})
</script>

<style scoped>
.officecraft-app {
  width: 100%;
  height: 100%;
  display: flex;
}
.officecraft-frame {
  flex: 1;
  width: 100%;
  height: 100%;
  border: 0;
}
</style>
