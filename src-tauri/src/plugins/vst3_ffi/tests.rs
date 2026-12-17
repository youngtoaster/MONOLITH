use super::*;
use std::cell::Cell;
use std::ptr::null_mut;
use std::sync::mpsc;
use std::time::Duration;

// Steinberg ivstmessage.h, encoded as the Windows COM GUID, not via vst3_uid().
const CONNECTION_IID: TUID = [
    0x6f, 0x15, 0xa4, 0x70, 0x6e, 0x6e, 0x26, 0x40, 0x98, 0x91, 0x48, 0xbf, 0xaa, 0x60, 0xd8, 0xd1,
];

#[test]
fn queries_the_windows_connection_point_interface() {
    assert_eq!(IID_ICONNECTION_POINT, CONNECTION_IID);
}

#[test]
fn editor_gesture_survives_a_busy_parameter_queue() {
    let pending = Arc::new(Mutex::new(vec![(42, 0.25)]));
    let draining = pending.lock().unwrap();
    let editor_pending = pending.clone();
    let (started, ready) = mpsc::channel();
    let (done, returned) = mpsc::channel();
    let editor = std::thread::spawn(move || unsafe {
        let handler = ComponentHandlerObj::new_raw(editor_pending, Arc::new(AtomicI32::new(0)));
        let vt = &*(*(handler as *const ComponentHandlerObj)).vtbl;
        started.send(()).unwrap();
        let status = (vt.performEdit)(handler, 42, 0.75);
        com_release(handler);
        let _ = done.send(());
        status
    });

    ready.recv().unwrap();
    // An old host would immediately acknowledge this gesture and silently lose it.
    let _ = returned.recv_timeout(Duration::from_millis(50));
    drop(draining);
    assert_eq!(editor.join().unwrap(), K_RESULT_OK);

    let mut changes = ParameterChangesObj::new_boxed();
    changes.drain_pending(&pending);
    unsafe {
        let raw = (&mut *changes as *mut ParameterChangesObj).cast();
        let vt = &*changes.vtbl;
        assert_eq!((vt.getParameterCount)(raw), 1);
        let point = (vt.getParameterData)(raw, 0);
        assert!(!point.is_null());
        let values = &*(*(point as *const ParamValueQueueObj)).vtbl;
        assert_eq!((values.getParameterId)(point), 42);
        let (mut offset, mut value) = (-1, 0.0);
        assert_eq!(
            (values.getPoint)(point, 0, &mut offset, &mut value),
            K_RESULT_OK
        );
        assert_eq!((offset, value), (0, 0.75));
    }
}

#[test]
fn busy_editor_does_not_repeat_old_parameter_changes() {
    let pending = Mutex::new(vec![(7, 0.25)]);
    let mut changes = ParameterChangesObj::new_boxed();
    changes.drain_pending(&pending);
    assert_eq!(changes.active_len, 1);
    let mut editing = pending.lock().unwrap();
    editing.push((7, 0.9));
    changes.drain_pending(&pending);
    assert_eq!(changes.active_len, 0);
    drop(editing);
    changes.drain_pending(&pending);
    assert_eq!(changes.active_len, 1);
    assert_eq!(changes.queues[0].value, 0.9);
    changes.drain_pending(&pending);
    assert_eq!(changes.active_len, 0);
}

#[repr(C)]
struct Endpoint {
    vtbl: &'static IConnectionPointVtbl,
    refs: Cell<u32>,
    peer: Cell<*mut c_void>,
    exposes_interface: bool,
    accepts_connection: bool,
}

impl Endpoint {
    fn new() -> Self {
        Self {
            vtbl: &ENDPOINT_VT,
            refs: Cell::new(1),
            peer: Cell::new(null_mut()),
            exposes_interface: true,
            accepts_connection: true,
        }
    }
    fn raw(&self) -> *mut c_void {
        (self as *const Self).cast_mut().cast()
    }
}

static ENDPOINT_VT: IConnectionPointVtbl = IConnectionPointVtbl {
    base: FUnknownVtbl {
        queryInterface: query,
        addRef: retain,
        release,
    },
    connect,
    disconnect,
    notify,
};

unsafe extern "system" fn query(
    this: *mut c_void,
    iid: *const TUID,
    out: *mut *mut c_void,
) -> TResult {
    if *iid != CONNECTION_IID || !(*this.cast::<Endpoint>()).exposes_interface {
        *out = null_mut();
        return K_NO_INTERFACE;
    }
    *out = this;
    retain(this);
    K_RESULT_OK
}

unsafe extern "system" fn retain(this: *mut c_void) -> u32 {
    let refs = &(*this.cast::<Endpoint>()).refs;
    refs.set(refs.get() + 1);
    refs.get()
}

unsafe extern "system" fn release(this: *mut c_void) -> u32 {
    let refs = &(*this.cast::<Endpoint>()).refs;
    refs.set(refs.get() - 1);
    refs.get()
}

unsafe extern "system" fn connect(this: *mut c_void, peer: *mut c_void) -> TResult {
    let point = &*this.cast::<Endpoint>();
    if !point.accepts_connection {
        return K_RESULT_FALSE;
    }
    point.peer.set(peer);
    K_RESULT_OK
}

unsafe extern "system" fn disconnect(this: *mut c_void, peer: *mut c_void) -> TResult {
    let point = &*this.cast::<Endpoint>();
    if point.peer.get() != peer {
        return K_RESULT_FALSE;
    }
    point.peer.set(null_mut());
    K_RESULT_OK
}

unsafe extern "system" fn notify(_: *mut c_void, _: *mut c_void) -> TResult {
    K_NOT_IMPLEMENTED
}

#[test]
fn split_controller_connects_both_ways_and_unwinds_partial_links() {
    let processor = Endpoint::new();
    let mut editor = Endpoint::new();
    let link = unsafe { ComponentConnection::connect(processor.raw(), editor.raw()) }.unwrap();
    assert_eq!(processor.peer.get(), editor.raw());
    assert_eq!(editor.peer.get(), processor.raw());
    assert_eq!((processor.refs.get(), editor.refs.get()), (2, 2));
    drop(link);
    assert!(processor.peer.get().is_null() && editor.peer.get().is_null());
    assert_eq!((processor.refs.get(), editor.refs.get()), (1, 1));

    editor.accepts_connection = false;
    for exposed in [true, false] {
        editor.exposes_interface = exposed;
        assert!(unsafe { ComponentConnection::connect(processor.raw(), editor.raw()) }.is_none());
        assert!(processor.peer.get().is_null() && editor.peer.get().is_null());
        assert_eq!((processor.refs.get(), editor.refs.get()), (1, 1));
    }
}
